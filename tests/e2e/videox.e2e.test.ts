import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { analyzePreviews, getOllamaStatus, VideoXService } from "@videox/core";
import { createHttpApp, startHttpServer } from "../../apps/server/src/http.js";
import { createMcpServer } from "../../apps/server/src/mcp.js";
import { startFakeOllama } from "./fake-ollama.js";
import { createMediaFixtures, sha256 } from "./fixtures.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("videoX disposable closed loop", () => {
  it("analyzes generated media, applies through HTTP, and restores byte-identical originals", async () => {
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
      getOllamaStatus: () => getOllamaStatus({ baseUrl: fakeOllama.url }),
    });
    const started = await startHttpServer(createHttpApp({ service }), 0);
    const baseUrl = `http://127.0.0.1:${started.port}`;

    try {
      const scanned = await service.scanFolder(mediaDir);
      await service.analyzeJob(scanned.id);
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

      const imageCounts = fakeOllama.requests.map((body) => {
        const messages = body.messages as Array<{ images?: string[] }>;
        return messages[0]?.images?.length ?? 0;
      }).sort();
      expect(fakeOllama.requests.every((body) => body.model === "qwen3.5:4b")).toBe(true);
      expect(imageCounts).toEqual([1, 3]);

      const mcpServer = createMcpServer(service, { reviewBaseUrl: baseUrl });
      const client = new Client({ name: "videox-e2e", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
      const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
      expect(toolNames).not.toEqual(expect.arrayContaining([expect.stringMatching(/apply|undo/i)]));
      await client.close();
      await mcpServer.close();
    } finally {
      await new Promise<void>((resolve, reject) => started.server.close((error) => error ? reject(error) : resolve()));
      await fakeOllama.close();
    }
  });
});
