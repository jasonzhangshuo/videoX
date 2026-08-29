import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { analyzeMaterialFrames, analyzePreviews, getOllamaStatus, VideoXService } from "@videox/core";
import { createHttpApp, startHttpServer } from "../../apps/server/src/http.js";
import { createMcpServer } from "../../apps/server/src/mcp.js";
import { startFakeOllama } from "./fake-ollama.js";
import { createMediaFixtures, sha256 } from "./fixtures.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("videoX disposable closed loop", () => {
  it("analyzes generated media, writes a ChatCut archive, applies through HTTP, and restores byte-identical originals", async () => {
    const mediaDir = await mkdtemp(join(tmpdir(), "videox-e2e-media-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-e2e-data-"));
    temporaryFolders.push(mediaDir, dataDir);
    const { imagePath, videoPath } = await createMediaFixtures(mediaDir);
    const originalImageHash = await sha256(imagePath);
    const originalVideoHash = await sha256(videoPath);
    const fakeOllama = await startFakeOllama();
    const service = new VideoXService({
      dataDir,
      analyzePreviews: (paths) => analyzePreviews(paths, { baseUrl: fakeOllama.url }),
      analyzeMaterialFrames: (frames) => analyzeMaterialFrames(frames, { baseUrl: fakeOllama.url }),
      getOllamaStatus: () => getOllamaStatus({ baseUrl: fakeOllama.url }),
    });
    const started = await startHttpServer(createHttpApp({ service }), 0);
    const baseUrl = `http://127.0.0.1:${started.port}`;

    try {
      const scanned = await service.scanFolder(mediaDir);
      await service.analyzeJob(scanned.id);
      const mcpServer = createMcpServer(service, { reviewBaseUrl: baseUrl });
      const client = new Client({ name: "videox-e2e", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
      let archive: { status?: string; manifestPath?: string; summaryPath?: string } = {};
      try {
        const toolNames = (await client.listTools()).tools.map((tool) => tool.name).sort();
        expect(toolNames).toEqual([
          "videox_analyze_job",
          "videox_job_status",
          "videox_review_job",
          "videox_scan_folder",
          "videox_setup_status",
        ]);
        const archiveStart = await client.callTool({
          name: "videox_analyze_job",
          arguments: { jobId: scanned.id, detailLevel: "chatcut" },
        });
        expect(archiveStart.isError).not.toBe(true);
        for (let attempt = 0; attempt < 1_000; attempt += 1) {
          const status = await client.callTool({ name: "videox_job_status", arguments: { jobId: scanned.id } });
          const text = status.content[0]?.type === "text" ? status.content[0].text : "{}";
          archive = (JSON.parse(text) as { archive?: typeof archive }).archive ?? {};
          if (["ready", "partial", "failed"].includes(archive.status ?? "")) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        await client.close();
        await mcpServer.close();
      }
      expect(archive).toEqual(expect.objectContaining({
        status: "ready",
        manifestPath: expect.any(String),
        summaryPath: expect.any(String),
      }));
      const manifest = JSON.parse(await readFile(archive.manifestPath!, "utf8")) as {
        schemaId: string;
        itemCount: number;
        totalSampleCount: number;
        items: Array<{ analysisPath?: string }>;
      };
      expect(manifest.schemaId).toBe("videox.chatcut.material-archive.v1");
      expect(manifest.itemCount).toBe(2);
      expect(manifest.totalSampleCount).toBe(4);
      for (const item of manifest.items) {
        const itemArchive = JSON.parse(await readFile(item.analysisPath!, "utf8")) as {
          observations: Array<{ previewPath: string }>;
        };
        for (const observation of itemArchive.observations) await access(observation.previewPath);
      }
      expect(await readFile(archive.summaryPath!, "utf8")).toContain("视觉覆盖：密集代表性采样，不是逐帧穷举");
      expect((await readdir(mediaDir)).sort()).toEqual(["original.jpg", "original.mp4"]);
      expect(await sha256(imagePath)).toBe(originalImageHash);
      expect(await sha256(videoPath)).toBe(originalVideoHash);

      const headers = { Authorization: `Bearer ${scanned.reviewToken}`, "content-type": "application/json" };
      const readyResponse = await fetch(`${baseUrl}/api/jobs/${scanned.id}`, { headers });
      const ready = await readyResponse.json() as { revision: number; items: Array<{ id: string; originalName: string }> };
      const edits = ready.items.map((item) => ({
        id: item.id,
        selected: true,
        proposedName: item.originalName.endsWith(".jpg") ? "edited-image.jpg" : "edited-video.mp4",
      }));
      const patchResponse = await fetch(`${baseUrl}/api/jobs/${scanned.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ revision: ready.revision, items: edits }),
      });
      expect(patchResponse.status).toBe(200);
      const patched = await patchResponse.json() as { revision: number };
      const applyResponse = await fetch(`${baseUrl}/api/jobs/${scanned.id}/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ revision: patched.revision, confirmed: true }),
      });
      expect(applyResponse.status).toBe(200);
      const applied = await applyResponse.json() as { transactionId: string; revision: number };
      expect((await readdir(mediaDir)).sort()).toEqual(["edited-image.jpg", "edited-video.mp4"]);

      const undoResponse = await fetch(`${baseUrl}/api/transactions/${applied.transactionId}/undo`, {
        method: "POST",
        headers,
        body: JSON.stringify({ revision: applied.revision, confirmed: true }),
      });
      expect(undoResponse.status).toBe(200);
      expect((await readdir(mediaDir)).sort()).toEqual(["original.jpg", "original.mp4"]);
      expect(await sha256(imagePath)).toBe(originalImageHash);
      expect(await sha256(videoPath)).toBe(originalVideoHash);

      const namingRequests = fakeOllama.requests.filter((body) => {
        const format = body.format as { properties?: Record<string, unknown> } | undefined;
        return Boolean(format?.properties?.title);
      });
      const materialRequests = fakeOllama.requests.filter((body) => {
        const format = body.format as { properties?: Record<string, unknown> } | undefined;
        return Boolean(format?.properties?.observations);
      });
      const imageCounts = (requests: Array<Record<string, unknown>>) => requests.map((body) => {
        const messages = body.messages as Array<{ images?: string[] }>;
        return messages[0]?.images?.length ?? 0;
      }).sort();
      expect(fakeOllama.requests.every((body) => body.model === "qwen3.5:4b")).toBe(true);
      expect(fakeOllama.requests.every((body) => body.think === false)).toBe(true);
      expect(imageCounts(namingRequests)).toEqual([1, 3]);
      expect(imageCounts(materialRequests)).toEqual([1, 3]);
    } finally {
      await new Promise<void>((resolve, reject) => started.server.close((error) => error ? reject(error) : resolve()));
      await fakeOllama.close();
    }
  }, 30_000);
});
