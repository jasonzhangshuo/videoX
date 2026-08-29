import { describe, expect, it } from "vitest";

import {
  MATERIAL_ARCHIVE_SCHEMA_ID,
  MaterialArchiveManifestSchema,
  VisualObservationSchema,
  computeMaterialSampleTimestamps,
  formatTimestamp,
} from "./material-archive.js";
import { ArchiveProgressSchema, JobSchema } from "./types.js";

describe("ChatCut material archive contracts", () => {
  it("computes deterministic adaptive video timestamps", () => {
    expect(computeMaterialSampleTimestamps(0.8)).toEqual([0.4]);
    expect(computeMaterialSampleTimestamps(4)).toEqual([0.5, 2, 3.5]);

    const long = computeMaterialSampleTimestamps(458.837);
    expect(long).toHaveLength(120);
    expect(long[0]).toBe(0.5);
    expect(long.at(-1)).toBe(458.337);
    expect(new Set(long).size).toBe(long.length);
  });

  it("rejects invalid durations and formats code-owned timestamps", () => {
    expect(() => computeMaterialSampleTimestamps(0)).toThrow("positive");
    expect(() => computeMaterialSampleTimestamps(Number.NaN)).toThrow("positive");
    expect(formatTimestamp(65.432)).toBe("00:01:05.432");
    expect(formatTimestamp(3_661.007)).toBe("01:01:01.007");
  });

  it("requires one-dimensional subjects and complete observations", () => {
    const valid = {
      sampleIndex: 0,
      timestampSeconds: 0.5,
      timestamp: "00:00:00.500",
      description: "一名人物坐在车内",
      subjects: ["人物", "汽车座椅"],
      actions: ["坐着"],
      setting: "汽车内部",
      visibleText: [],
      framing: "medium",
      qualityNotes: ["主体清晰"],
      uncertainties: [],
      confidence: 0.92,
      previewPath: "/tmp/frame.jpg",
    };

    expect(VisualObservationSchema.parse(valid)).toEqual(valid);
    expect(() => VisualObservationSchema.parse({ ...valid, subjects: [["人物"]] })).toThrow();
    expect(() => VisualObservationSchema.parse({ ...valid, sampleIndex: 0.5 })).toThrow();
  });

  it("keeps archive progress optional for existing jobs", () => {
    const baseJob = {
      id: "job-1",
      folderPath: "/tmp/media",
      status: "ready",
      revision: 2,
      reviewTokenHash: "a".repeat(64),
      items: [],
      createdAt: "2026-08-29T00:00:00.000Z",
      updatedAt: "2026-08-29T00:00:00.000Z",
    };
    expect(JobSchema.parse(baseJob).archive).toBeUndefined();

    const archive = ArchiveProgressSchema.parse({
      status: "analyzing",
      schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
      completedItems: 1,
      totalItems: 3,
      completedSamples: 4,
      totalSamples: 12,
    });
    expect(JobSchema.parse({ ...baseJob, archive }).archive).toEqual(archive);
  });

  it("validates the machine-readable manifest boundary flags", () => {
    const manifest = MaterialArchiveManifestSchema.parse({
      schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
      jobId: "job-1",
      sourceFolder: "/tmp/media",
      generatedAt: "2026-08-29T00:00:00.000Z",
      model: "qwen3.5:4b",
      sampling: { targetIntervalSeconds: 2, minimumSamples: 3, maximumSamples: 120, batchSize: 6 },
      visualCoverage: "sampled",
      audioAnalyzed: false,
      transcriptIncluded: false,
      itemCount: 0,
      successfulItemCount: 0,
      failedItemCount: 0,
      totalSampleCount: 0,
      items: [],
    });

    expect(manifest.visualCoverage).toBe("sampled");
    expect(manifest.audioAnalyzed).toBe(false);
    expect(manifest.transcriptIncluded).toBe(false);
  });
});
