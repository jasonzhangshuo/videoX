import { z } from "zod";

export const MediaKindSchema = z.enum(["image", "video"]);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const JobStatusSchema = z.enum(["scanned", "analyzing", "ready", "applied", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const MATERIAL_ARCHIVE_SCHEMA_ID = "videox.chatcut.material-archive.v1" as const;

export const ArchiveProgressSchema = z.object({
  status: z.enum(["queued", "analyzing", "ready", "partial", "failed"]),
  schemaId: z.literal(MATERIAL_ARCHIVE_SCHEMA_ID),
  completedItems: z.number().int().nonnegative(),
  totalItems: z.number().int().nonnegative(),
  completedSamples: z.number().int().nonnegative(),
  totalSamples: z.number().int().nonnegative(),
  manifestPath: z.string().min(1).optional(),
  summaryPath: z.string().min(1).optional(),
  itemErrors: z.array(z.object({
    itemId: z.string().min(1),
    originalName: z.string().min(1),
    error: z.string().min(1),
  })).optional(),
  error: z.string().optional(),
});
export type ArchiveProgress = z.infer<typeof ArchiveProgressSchema>;

export const FileFingerprintSchema = z.object({
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
});
export type FileFingerprint = z.infer<typeof FileFingerprintSchema>;

export const MediaAnalysisSchema = z.object({
  title: z.string().min(1),
  subjects: z.array(z.string()),
  scene: z.string(),
  confidence: z.number().min(0).max(1),
});
export type MediaAnalysis = z.infer<typeof MediaAnalysisSchema>;

export const MediaItemSchema = z.object({
  id: z.string().min(1),
  sourcePath: z.string().min(1),
  originalName: z.string().min(1),
  extension: z.string().startsWith("."),
  kind: MediaKindSchema,
  fingerprint: FileFingerprintSchema,
  capturedAt: z.string().datetime(),
  durationSeconds: z.number().nonnegative().optional(),
  previewPaths: z.array(z.string()),
  analysis: MediaAnalysisSchema.optional(),
  proposedName: z.string().optional(),
  selected: z.boolean(),
  error: z.string().optional(),
});
export type MediaItem = z.infer<typeof MediaItemSchema>;

export const JobSchema = z.object({
  id: z.string().min(1),
  folderPath: z.string().min(1),
  status: JobStatusSchema,
  revision: z.number().int().nonnegative(),
  reviewTokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  items: z.array(MediaItemSchema),
  archive: ArchiveProgressSchema.optional(),
  transactionId: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Job = z.infer<typeof JobSchema>;

export const RenameOperationSchema = z.object({
  itemId: z.string().min(1),
  sourcePath: z.string().min(1),
  targetPath: z.string().min(1),
  fingerprint: FileFingerprintSchema,
});
export type RenameOperation = z.infer<typeof RenameOperationSchema>;

export const RenameTransactionSchema = z.object({
  id: z.string().min(1),
  jobId: z.string().min(1),
  status: z.enum(["prepared", "applying", "applied", "rolling_back", "undone", "failed"]),
  operations: z.array(RenameOperationSchema),
  stagedOperationIds: z.array(z.string()),
  completedOperationIds: z.array(z.string()),
  pendingOperation: z.object({
    phase: z.enum(["stage", "finalize", "rollback", "undo_stage", "undo_finalize"]),
    itemId: z.string(),
  }).optional(),
  error: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RenameTransaction = z.infer<typeof RenameTransactionSchema>;
