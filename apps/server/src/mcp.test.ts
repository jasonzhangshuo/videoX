import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { VideoXService } from "@videox/core";
import { createMcpServer } from "./mcp.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function fixtureService() {
  const dataDir = await mkdtemp(join(tmpdir(), "videox-mcp-data-"));
  temporaryFolders.push(dataDir);
  return new VideoXService({
    dataDir,
    probeMedia: async () => ({ creationTime: "2026-08-29T01:02:03.000Z" }),
    createPreviews: async (_item, cacheDir) => {
      await mkdir(cacheDir, { recursive: true });
      const preview = join(cacheDir, "preview.jpg");
      await writeFile(preview, "preview");
      return [preview];
    },
    analyzePreviews: async () => ({ title: "MCP测试", subjects: [], scene: "室内", confidence: 0.9 }),
    extractMaterialFrames: async (_item, frameDirectory) => [{
      sampleIndex: 0,
      timestampSeconds: 0,
      timestamp: "00:00:00.000",
      previewPath: join(frameDirectory, "frame.jpg"),
    }],
    analyzeMaterialFrames: async (frames) => [{
      sampleIndex: 0,
      timestampSeconds: 0,
      timestamp: "00:00:00.000",
      description: "MCP 档案测试画面",
      subjects: ["生成素材"],
      actions: [],
      setting: "室内",
      visibleText: [],
      framing: "medium",
      qualityNotes: [],
      uncertainties: [],
      confidence: 0.9,
      previewPath: frames[0]!.previewPath,
    }],
    computeIdentifier: async () => "a1b2c3d4",
    getOllamaStatus: async () => ({ serviceReady: true, modelReady: true, model: "qwen3.5:4b" }),
  });
}

async function connect(service: VideoXService) {
  const server = createMcpServer(service, { reviewBaseUrl: "http://127.0.0.1:47831" });
  const client = new Client({ name: "videox-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

describe("safe Hermes MCP surface", () => {
  it("lists exactly five non-destructive tools", async () => {
    const { client, server } = await connect(await fixtureService());
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();

    expect(names).toEqual([
      "videox_analyze_job",
      "videox_job_status",
      "videox_review_job",
      "videox_scan_folder",
      "videox_setup_status",
    ]);
    expect(names).not.toContain("videox_apply_plan");
    expect(names).not.toContain("videox_undo");
    await client.close();
    await server.close();
  });

  it("scans and reviews disposable files without exposing a mutation call", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-mcp-media-"));
    temporaryFolders.push(root);
    await writeFile(join(root, "fixture.jpg"), "unchanged bytes");
    const { client, server } = await connect(await fixtureService());

    const scan = await client.callTool({ name: "videox_scan_folder", arguments: { folderPath: root } });
    const scanText = scan.content[0]?.type === "text" ? scan.content[0].text : "{}";
    const jobId = (JSON.parse(scanText) as { jobId: string }).jobId;
    await client.callTool({ name: "videox_analyze_job", arguments: { jobId } });
    const review = await client.callTool({ name: "videox_review_job", arguments: { jobId } });
    const reviewText = review.content[0]?.type === "text" ? review.content[0].text : "{}";

    expect((JSON.parse(reviewText) as { reviewUrl: string }).reviewUrl).toContain("token=");
    expect(await readdir(root)).toEqual(["fixture.jpg"]);
    const invalid = await client.callTool({ name: "videox_scan_folder", arguments: { folderPath: join(root, "missing") } });
    expect(invalid.isError).toBe(true);
    await client.close();
    await server.close();
  });

  it("starts a ChatCut archive through the existing analyze tool", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-mcp-archive-media-"));
    temporaryFolders.push(root);
    await writeFile(join(root, "fixture.jpg"), "unchanged bytes");
    const { client, server } = await connect(await fixtureService());

    const scan = await client.callTool({ name: "videox_scan_folder", arguments: { folderPath: root } });
    const scanText = scan.content[0]?.type === "text" ? scan.content[0].text : "{}";
    const jobId = (JSON.parse(scanText) as { jobId: string }).jobId;
    const started = await client.callTool({
      name: "videox_analyze_job",
      arguments: { jobId, detailLevel: "chatcut" },
    });
    const startedText = started.content[0]?.type === "text" ? started.content[0].text : "{}";
    expect((JSON.parse(startedText) as { archive?: { status?: string } }).archive?.status).toMatch(/queued|analyzing|ready/);

    let terminal: { archive?: { status?: string; manifestPath?: string; summaryPath?: string } } = {};
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await client.callTool({ name: "videox_job_status", arguments: { jobId } });
      const text = status.content[0]?.type === "text" ? status.content[0].text : "{}";
      terminal = JSON.parse(text) as typeof terminal;
      if (["ready", "partial", "failed"].includes(terminal.archive?.status ?? "")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(terminal.archive).toEqual(expect.objectContaining({
      status: "ready",
      manifestPath: expect.any(String),
      summaryPath: expect.any(String),
    }));
    expect(await readdir(root)).toEqual(["fixture.jpg"]);
    await client.close();
    await server.close();
  });
});
