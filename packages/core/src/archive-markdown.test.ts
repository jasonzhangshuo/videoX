import { describe, expect, it } from "vitest";

import { renderMaterialArchiveMarkdown } from "./archive-markdown.js";
import {
  MATERIAL_ARCHIVE_SCHEMA_ID,
  MATERIAL_SAMPLING,
  MATERIAL_SAMPLING_VERSION,
  type MaterialArchiveManifest,
  type MaterialItemArchive,
} from "./material-archive.js";

describe("material archive Markdown", () => {
  it("renders evidence boundaries and escapes table cells", () => {
    const item: MaterialItemArchive = {
      schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
      samplingVersion: MATERIAL_SAMPLING_VERSION,
      jobId: "job-1",
      itemId: "item-1",
      originalName: "clip|one.mp4",
      sourcePath: "/tmp/media/clip|one.mp4",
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
      observations: [{
        sampleIndex: 1,
        timestampSeconds: 2,
        timestamp: "00:00:02.000",
        description: "桌面|窗口\n第二行",
        subjects: ["书本", "咖啡杯"],
        actions: [],
        setting: "室内",
        visibleText: ["四千周"],
        framing: "detail",
        qualityNotes: ["轻微反光"],
        uncertainties: ["小字无法辨认"],
        confidence: 0.9,
        previewPath: "/tmp/frame|1.jpg",
      }],
    };
    const manifest: MaterialArchiveManifest = {
      schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
      jobId: "job-1",
      sourceFolder: "/tmp/media",
      generatedAt: "2026-08-29T01:00:00.000Z",
      model: "qwen3.5:4b",
      sampling: MATERIAL_SAMPLING,
      visualCoverage: "sampled",
      audioAnalyzed: false,
      transcriptIncluded: false,
      itemCount: 1,
      successfulItemCount: 1,
      failedItemCount: 0,
      totalSampleCount: 1,
      items: [{
        itemId: item.itemId,
        originalName: item.originalName,
        sourcePath: item.sourcePath,
        kind: item.kind,
        durationSeconds: item.durationSeconds,
        capturedAt: item.capturedAt,
        fingerprint: item.fingerprint,
        identifier: item.identifier,
        analysisPath: "/tmp/item.json",
        frameDirectory: "/tmp/frames",
        sampleCount: 1,
        status: "ready",
      }],
    };

    const markdown = renderMaterialArchiveMarkdown(manifest, [item]);

    expect(markdown).toContain("视觉覆盖：密集代表性采样，不是逐帧穷举");
    expect(markdown).toContain("音频分析：否");
    expect(markdown).toContain("00:00:02.000");
    expect(markdown).toContain("桌面\\|窗口 第二行");
    expect(markdown).not.toContain("桌面|窗口");
    expect(markdown).toContain("clip\\|one.mp4");
  });
});
