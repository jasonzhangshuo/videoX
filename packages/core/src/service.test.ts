import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { VideoXService } from "./service.js";
import type { VisualObservation } from "./material-archive.js";

const temporaryFolders: string[] = [];

function observation(previewPath: string, sampleIndex = 0): VisualObservation {
  return {
    sampleIndex,
    timestampSeconds: 0,
    timestamp: "00:00:00.000",
    description: "一次性测试画面",
    subjects: ["生成素材"],
    actions: [],
    setting: "测试环境",
    visibleText: [],
    framing: "medium",
    qualityNotes: [],
    uncertainties: [],
    confidence: 0.9,
    previewPath,
  };
}

async function waitForArchive(service: VideoXService, jobId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await service.getJobStatus(jobId);
    const archive = status.archive as { status?: string } | undefined;
    if (["ready", "partial", "failed"].includes(archive?.status ?? "")) return archive!;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Archive did not reach a terminal state");
}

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

  it("starts one background archive, persists progress, and reuses a completed item", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-service-archive-media-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-service-archive-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "photo.jpg"), "disposable fixture");
    let archiveAnalysisCalls = 0;
    let releaseAnalysis!: () => void;
    const analysisGate = new Promise<void>((resolve) => {
      releaseAnalysis = resolve;
    });
    const options = {
      dataDir,
      probeMedia: async () => ({ creationTime: "2026-08-29T01:02:03.000Z", width: 100, height: 100 }),
      createPreviews: async (_item: unknown, cacheDir: string) => {
        await mkdir(cacheDir, { recursive: true });
        const preview = join(cacheDir, "preview.jpg");
        await writeFile(preview, "preview");
        return [preview];
      },
      analyzePreviews: async () => ({ title: "测试图片", subjects: ["生成素材"], scene: "测试", confidence: 0.9 }),
      computeIdentifier: async () => "a1b2c3d4",
      getOllamaStatus: async () => ({ serviceReady: true, modelReady: true, model: "qwen3.5:4b" }),
      extractMaterialFrames: async (_item: unknown, frameDirectory: string) => [{
        sampleIndex: 0,
        timestampSeconds: 0,
        timestamp: "00:00:00.000",
        previewPath: join(frameDirectory, "frame.jpg"),
      }],
      analyzeMaterialFrames: async (frames: Array<{ previewPath: string }>) => {
        archiveAnalysisCalls += 1;
        await analysisGate;
        return [observation(frames[0]!.previewPath)];
      },
    };
    const service = new VideoXService(options);
    const scanned = await service.scanFolder(root);
    await service.analyzeJob(scanned.id);

    const first = await service.startMaterialArchive(scanned.id);
    const second = await service.startMaterialArchive(scanned.id);
    expect(["queued", "analyzing"]).toContain(first.status);
    expect(["queued", "analyzing"]).toContain(second.status);
    releaseAnalysis();
    const completed = await waitForArchive(service, scanned.id);

    expect(archiveAnalysisCalls).toBe(1);
    expect(completed).toEqual(expect.objectContaining({
      status: "ready",
      completedItems: 1,
      totalItems: 1,
      completedSamples: 1,
      totalSamples: 1,
      manifestPath: expect.any(String),
      summaryPath: expect.any(String),
    }));
    const manifest = JSON.parse(await readFile(completed.manifestPath as string, "utf8")) as { successfulItemCount: number };
    expect(manifest.successfulItemCount).toBe(1);
    expect(await readFile(completed.summaryPath as string, "utf8")).toContain("一次性测试画面");

    const stored = await service.store.loadJob(scanned.id);
    stored.archive = { ...stored.archive!, status: "partial" };
    await service.store.saveJob(stored);
    const resumed = new VideoXService({
      ...options,
      analyzeMaterialFrames: async () => {
        throw new Error("Reusable item should not be analyzed again");
      },
    });
    await resumed.startMaterialArchive(scanned.id);
    await expect(waitForArchive(resumed, scanned.id)).resolves.toEqual(expect.objectContaining({ status: "ready" }));
  });

  it("isolates one item failure and finishes a partial archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-service-partial-media-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-service-partial-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "bad.jpg"), "bad fixture");
    await writeFile(join(root, "good.jpg"), "good fixture");
    const service = new VideoXService({
      dataDir,
      probeMedia: async () => ({ creationTime: "2026-08-29T01:02:03.000Z", width: 100, height: 100 }),
      createPreviews: async (item, cacheDir) => {
        await mkdir(cacheDir, { recursive: true });
        const preview = join(cacheDir, item.originalName);
        await writeFile(preview, "preview");
        return [preview];
      },
      analyzePreviews: async () => ({ title: "测试图片", subjects: [], scene: "测试", confidence: 0.9 }),
      computeIdentifier: async (sourcePath) => sourcePath.includes("bad") ? "bad00000" : "c0ffee00",
      getOllamaStatus: async () => ({ serviceReady: true, modelReady: true, model: "qwen3.5:4b" }),
      extractMaterialFrames: async (item, frameDirectory) => [{
        sampleIndex: 0,
        timestampSeconds: 0,
        timestamp: "00:00:00.000",
        previewPath: join(frameDirectory, item.originalName),
      }],
      analyzeMaterialFrames: async (frames) => {
        if (frames[0]!.previewPath.includes("bad")) throw new Error("deliberate item failure");
        return [observation(frames[0]!.previewPath)];
      },
    });
    const scanned = await service.scanFolder(root);
    await service.analyzeJob(scanned.id);

    await service.startMaterialArchive(scanned.id);
    const completed = await waitForArchive(service, scanned.id);

    expect(completed).toEqual(expect.objectContaining({
      status: "partial",
      completedItems: 2,
      totalItems: 2,
      completedSamples: 1,
      totalSamples: 2,
      itemErrors: [expect.objectContaining({
        originalName: "bad.jpg",
        error: expect.stringContaining("deliberate item failure"),
      })],
    }));
    const manifest = JSON.parse(await readFile(completed.manifestPath as string, "utf8")) as {
      successfulItemCount: number;
      failedItemCount: number;
      items: Array<{ status: string; error?: string }>;
    };
    expect(manifest.successfulItemCount).toBe(1);
    expect(manifest.failedItemCount).toBe(1);
    expect(manifest.items.find((item) => item.status === "failed")?.error).toContain("deliberate item failure");
  });
});
