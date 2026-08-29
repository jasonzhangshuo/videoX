import { z } from "zod";

import {
  FileFingerprintSchema,
  MATERIAL_ARCHIVE_SCHEMA_ID,
  MediaKindSchema,
} from "./types.js";

export { MATERIAL_ARCHIVE_SCHEMA_ID } from "./types.js";

export const MATERIAL_SAMPLING_VERSION = "adaptive-2s-max120-v1" as const;
export const MATERIAL_SAMPLING = {
  targetIntervalSeconds: 2,
  minimumSamples: 3,
  maximumSamples: 120,
  batchSize: 6,
} as const;

const TimestampSchema = z.string().regex(/^\d{2,}:\d{2}:\d{2}\.\d{3}$/);

export const VisualFramingSchema = z.enum([
  "extreme-wide",
  "wide",
  "medium",
  "close-up",
  "extreme-close-up",
  "detail",
  "screen",
  "unknown",
]);
export type VisualFraming = z.infer<typeof VisualFramingSchema>;

export const VisualObservationSchema = z.object({
  sampleIndex: z.number().int().nonnegative(),
  timestampSeconds: z.number().nonnegative(),
  timestamp: TimestampSchema,
  description: z.string().min(1),
  subjects: z.array(z.string()),
  actions: z.array(z.string()),
  setting: z.string(),
  visibleText: z.array(z.string()),
  framing: VisualFramingSchema,
  qualityNotes: z.array(z.string()),
  uncertainties: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  previewPath: z.string().min(1),
});
export type VisualObservation = z.infer<typeof VisualObservationSchema>;

export const MaterialSamplingSchema = z.object({
  targetIntervalSeconds: z.number().positive(),
  minimumSamples: z.number().int().positive(),
  maximumSamples: z.number().int().positive(),
  batchSize: z.number().int().positive(),
});
export type MaterialSampling = z.infer<typeof MaterialSamplingSchema>;

export const MaterialItemArchiveSchema = z.object({
  schemaId: z.literal(MATERIAL_ARCHIVE_SCHEMA_ID),
  samplingVersion: z.literal(MATERIAL_SAMPLING_VERSION),
  jobId: z.string().min(1),
  itemId: z.string().min(1),
  originalName: z.string().min(1),
  sourcePath: z.string().min(1),
  kind: MediaKindSchema,
  durationSeconds: z.number().nonnegative().optional(),
  capturedAt: z.string().datetime(),
  fingerprint: FileFingerprintSchema,
  identifier: z.string().regex(/^[a-f0-9]{8}$/),
  model: z.string().min(1),
  generatedAt: z.string().datetime(),
  visualCoverage: z.literal("sampled"),
  audioAnalyzed: z.literal(false),
  transcriptIncluded: z.literal(false),
  observations: z.array(VisualObservationSchema),
});
export type MaterialItemArchive = z.infer<typeof MaterialItemArchiveSchema>;

export const MaterialArchiveManifestItemSchema = z.object({
  itemId: z.string().min(1),
  originalName: z.string().min(1),
  sourcePath: z.string().min(1),
  kind: MediaKindSchema,
  durationSeconds: z.number().nonnegative().optional(),
  capturedAt: z.string().datetime(),
  fingerprint: FileFingerprintSchema,
  identifier: z.string().regex(/^[a-f0-9]{8}$/).optional(),
  analysisPath: z.string().min(1).optional(),
  frameDirectory: z.string().min(1).optional(),
  sampleCount: z.number().int().nonnegative(),
  status: z.enum(["ready", "failed"]),
  error: z.string().optional(),
});
export type MaterialArchiveManifestItem = z.infer<typeof MaterialArchiveManifestItemSchema>;

export const MaterialArchiveManifestSchema = z.object({
  schemaId: z.literal(MATERIAL_ARCHIVE_SCHEMA_ID),
  jobId: z.string().min(1),
  sourceFolder: z.string().min(1),
  generatedAt: z.string().datetime(),
  model: z.string().min(1),
  sampling: MaterialSamplingSchema,
  visualCoverage: z.literal("sampled"),
  audioAnalyzed: z.literal(false),
  transcriptIncluded: z.literal(false),
  itemCount: z.number().int().nonnegative(),
  successfulItemCount: z.number().int().nonnegative(),
  failedItemCount: z.number().int().nonnegative(),
  totalSampleCount: z.number().int().nonnegative(),
  items: z.array(MaterialArchiveManifestItemSchema),
});
export type MaterialArchiveManifest = z.infer<typeof MaterialArchiveManifestSchema>;

function roundMillis(value: number): number {
  return Number(value.toFixed(3));
}

export function computeMaterialSampleTimestamps(durationSeconds: number): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Video duration must be positive");
  }
  if (durationSeconds <= 1) return [roundMillis(durationSeconds / 2)];

  const start = Math.min(0.5, durationSeconds / 2);
  const end = Math.max(start, durationSeconds - 0.5);
  const count = Math.min(
    MATERIAL_SAMPLING.maximumSamples,
    Math.max(MATERIAL_SAMPLING.minimumSamples, Math.floor(durationSeconds / MATERIAL_SAMPLING.targetIntervalSeconds) + 1),
  );
  return Array.from({ length: count }, (_, index) => (
    roundMillis(start + ((end - start) * index) / (count - 1))
  )).filter((value, index, values) => index === 0 || value !== values[index - 1]);
}

export function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("Timestamp must be non-negative");
  const totalMilliseconds = Math.round(seconds * 1_000);
  const milliseconds = totalMilliseconds % 1_000;
  const totalSeconds = Math.floor(totalMilliseconds / 1_000);
  const second = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minute = totalMinutes % 60;
  const hour = Math.floor(totalMinutes / 60);
  return [hour.toString().padStart(2, "0"), minute.toString().padStart(2, "0"), second.toString().padStart(2, "0")].join(":")
    + `.${milliseconds.toString().padStart(3, "0")}`;
}
