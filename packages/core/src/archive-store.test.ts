import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MaterialArchiveStore } from "./archive-store.js";
import {
  MATERIAL_ARCHIVE_SCHEMA_ID,
  MATERIAL_SAMPLING,
  MATERIAL_SAMPLING_VERSION,
  type MaterialArchiveManifest,
  type MaterialItemArchive,
} from "./material-archive.js";
import { JsonStore } from "./store.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

function itemArchive(): MaterialItemArchive {
  return {
    schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
    samplingVersion: MATERIAL_SAMPLING_VERSION,
    jobId: "job-1",
    itemId: "item-1",
    originalName: "clip.mp4",
    sourcePath: "/tmp/media/clip.mp4",
    kind: "video",
    durationSeconds: 4,
    capturedAt: "2026-08-29T00:00:00.000Z",
    fingerprint: { size: 100, mtimeMs: 200 },
    identifier: "a1b2c3d4",
    model: "qwen3.5:4b",
    generatedAt: "2026-08-29T01:00:00.000Z",
    visualCoverage: "sampled",
    audioAnalyzed: false,
    transcriptIncluded: false,
    observations: [],
  };
}

function manifest(): MaterialArchiveManifest {
  return {
    schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
    jobId: "job-1",
    sourceFolder: "/tmp/media",
    generatedAt: "2026-08-29T01:00:00.000Z",
    model: "qwen3.5:4b",
    sampling: MATERIAL_SAMPLING,
    visualCoverage: "sampled",
    audioAnalyzed: false,
    transcriptIncluded: false,
    itemCount: 0,
    successfulItemCount: 0,
    failedItemCount: 0,
    totalSampleCount: 0,
    items: [],
  };
}

describe("material archive store", () => {
  it("atomically persists and reuses only matching item artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-archive-store-"));
    temporaryFolders.push(root);
    const store = new MaterialArchiveStore(new JsonStore(root));
    const item = itemArchive();

    await store.saveItem(item);
    const matching = await store.loadReusableItem("job-1", "item-1", {
      sourcePath: item.sourcePath,
      fingerprint: item.fingerprint,
      model: item.model,
      samplingVersion: item.samplingVersion,
    });

    expect(matching).toEqual(item);
    await expect(store.loadReusableItem("job-1", "item-1", {
      sourcePath: item.sourcePath,
      fingerprint: { ...item.fingerprint, size: 101 },
      model: item.model,
      samplingVersion: item.samplingVersion,
    })).resolves.toBeUndefined();
    await expect(store.loadReusableItem("job-1", "item-1", {
      sourcePath: item.sourcePath,
      fingerprint: item.fingerprint,
      model: "another-model",
      samplingVersion: item.samplingVersion,
    })).resolves.toBeUndefined();
    expect((await readdir(store.itemsDirectory("job-1"))).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("writes validated manifest and Markdown to stable paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-archive-final-"));
    temporaryFolders.push(root);
    const store = new MaterialArchiveStore(new JsonStore(root));

    const manifestPath = await store.saveManifest(manifest());
    const summaryPath = await store.saveSummary("job-1", "# summary\n");

    expect(manifestPath).toBe(join(root, "archives", "job-1", "manifest.json"));
    expect(summaryPath).toBe(join(root, "archives", "job-1", "summary.md"));
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(manifest());
    expect(await readFile(summaryPath, "utf8")).toBe("# summary\n");
  });
});
