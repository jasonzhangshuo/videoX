import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { VideoXService } from "./service.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("VideoXService", () => {
  it("moves a scanned job to ready with deterministic proposals", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-service-media-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-service-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "photo.jpg"), "disposable fixture");
    const service = new VideoXService({
      dataDir,
      probeMedia: async () => ({ creationTime: "2026-08-29T01:02:03.000Z", width: 100, height: 100 }),
      createPreviews: async (_item, cacheDir) => {
        await mkdir(cacheDir, { recursive: true });
        const preview = join(cacheDir, "preview.jpg");
        await writeFile(preview, "preview");
        return [preview];
      },
      analyzePreviews: async () => ({ title: "海边日落", subjects: ["海面"], scene: "傍晚", confidence: 0.91 }),
      computeIdentifier: async () => "a1b2c3d4",
      getOllamaStatus: async () => ({ serviceReady: true, modelReady: true, model: "qwen3.5:4b" }),
    });

    const job = await service.scanFolder(root);
    expect(job.status).toBe("scanned");
    expect(job.reviewToken).toMatch(/^[a-f0-9]{64}$/);

    const analyzed = await service.analyzeJob(job.id);
    expect(analyzed.status).toBe("ready");
    expect(analyzed.items[0]?.proposedName).toBe("20260829_海边日落_a1b2c3d4.jpg");
    expect(analyzed.revision).toBeGreaterThan(job.revision);
  });
});
