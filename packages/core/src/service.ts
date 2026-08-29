import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { renderMaterialArchiveMarkdown } from "./archive-markdown.js";
import { MaterialArchiveStore } from "./archive-store.js";
import { createPreviews as defaultCreatePreviews, probeMedia as defaultProbeMedia, type MediaMetadata } from "./ffmpeg.js";
import {
  MATERIAL_ARCHIVE_SCHEMA_ID,
  MATERIAL_SAMPLING,
  MATERIAL_SAMPLING_VERSION,
  MaterialArchiveManifestSchema,
  MaterialItemArchiveSchema,
  computeMaterialSampleTimestamps,
  type MaterialArchiveManifestItem,
  type MaterialItemArchive,
} from "./material-archive.js";
import { analyzeMaterialFrames as defaultAnalyzeMaterialFrames, extractMaterialFrames as defaultExtractMaterialFrames } from "./material-analysis.js";
import { allocateUniqueNames, computeIdentifier as defaultComputeIdentifier, renderProposedName } from "./naming.js";
import { analyzePreviews as defaultAnalyzePreviews, getOllamaStatus as defaultGetOllamaStatus, pullModel as defaultPullModel, type OllamaStatus, type PullProgress } from "./ollama.js";
import { scanFolder as defaultScanFolder } from "./scanner.js";
import { JsonStore } from "./store.js";
import { applyTransaction as defaultApplyTransaction, prepareTransaction as defaultPrepareTransaction, undoTransaction as defaultUndoTransaction } from "./transactions.js";
import type { ArchiveProgress, Job, MediaAnalysis, MediaItem, RenameTransaction } from "./types.js";

const execFileAsync = promisify(execFile);

export type JobWithReviewToken = Job & { reviewToken: string };

export interface VideoXServiceOptions {
  dataDir?: string;
  store?: JsonStore;
  scanFolder?: typeof defaultScanFolder;
  probeMedia?: (filePath: string) => Promise<MediaMetadata>;
  createPreviews?: typeof defaultCreatePreviews;
  analyzePreviews?: (previewPaths: string[]) => Promise<MediaAnalysis>;
  extractMaterialFrames?: typeof defaultExtractMaterialFrames;
  analyzeMaterialFrames?: typeof defaultAnalyzeMaterialFrames;
  computeIdentifier?: typeof defaultComputeIdentifier;
  getOllamaStatus?: () => Promise<OllamaStatus>;
  pullModel?: (onProgress: (progress: PullProgress) => void) => Promise<void>;
  prepareTransaction?: typeof defaultPrepareTransaction;
  applyTransaction?: typeof defaultApplyTransaction;
  undoTransaction?: typeof defaultUndoTransaction;
  archiveStore?: MaterialArchiveStore;
}

export interface JobItemEdit {
  id: string;
  selected: boolean;
  proposedName?: string;
}

export interface SetupStatus {
  ffmpegReady: boolean;
  ffprobeReady: boolean;
  ollama: OllamaStatus;
  guidance: string[];
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newReviewToken(): string {
  return randomBytes(32).toString("hex");
}

function formatDate(isoDate: string): string {
  return isoDate.slice(0, 10).replaceAll("-", "");
}

export class VideoXService {
  readonly store: JsonStore;
  readonly archiveStore: MaterialArchiveStore;
  private readonly dependencies: Required<Omit<VideoXServiceOptions, "dataDir" | "store" | "archiveStore">>;
  private readonly reviewTokens = new Map<string, string>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly archiveTasks = new Map<string, Promise<void>>();

  constructor(options: VideoXServiceOptions = {}) {
    this.store = options.store ?? new JsonStore(options.dataDir ?? process.env.VIDEOX_DATA_DIR ?? path.join(homedir(), ".videox"));
    this.archiveStore = options.archiveStore ?? new MaterialArchiveStore(this.store);
    this.dependencies = {
      scanFolder: options.scanFolder ?? defaultScanFolder,
      probeMedia: options.probeMedia ?? defaultProbeMedia,
      createPreviews: options.createPreviews ?? defaultCreatePreviews,
      analyzePreviews: options.analyzePreviews ?? defaultAnalyzePreviews,
      extractMaterialFrames: options.extractMaterialFrames ?? defaultExtractMaterialFrames,
      analyzeMaterialFrames: options.analyzeMaterialFrames ?? defaultAnalyzeMaterialFrames,
      computeIdentifier: options.computeIdentifier ?? defaultComputeIdentifier,
      getOllamaStatus: options.getOllamaStatus ?? defaultGetOllamaStatus,
      pullModel: options.pullModel ?? defaultPullModel,
      prepareTransaction: options.prepareTransaction ?? defaultPrepareTransaction,
      applyTransaction: options.applyTransaction ?? defaultApplyTransaction,
      undoTransaction: options.undoTransaction ?? defaultUndoTransaction,
    };
  }

  async scanFolder(folderPath: string): Promise<JobWithReviewToken> {
    const items = await this.dependencies.scanFolder(folderPath);
    const reviewToken = newReviewToken();
    const now = new Date().toISOString();
    const job: Job = {
      id: crypto.randomUUID(),
      folderPath: path.resolve(folderPath),
      status: "scanned",
      revision: 0,
      reviewTokenHash: hashToken(reviewToken),
      items,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveJob(job);
    this.reviewTokens.set(job.id, reviewToken);
    return { ...job, reviewToken };
  }

  async analyzeJob(jobId: string): Promise<Job> {
    const setup = await this.dependencies.getOllamaStatus();
    if (!setup.serviceReady || !setup.modelReady) {
      throw new Error(setup.guidance ?? `Ollama model ${setup.model} is not ready`);
    }
    return this.withJobLock(jobId, async () => {
      const job = await this.store.loadJob(jobId);
      if (job.status !== "scanned" && job.status !== "ready") throw new Error(`Job cannot be analyzed from status ${job.status}`);
      job.status = "analyzing";
      await this.persistJobChange(job);
      for (const item of job.items) {
        try {
          const metadata = await this.dependencies.probeMedia(item.sourcePath);
          if (metadata.durationSeconds !== undefined) item.durationSeconds = metadata.durationSeconds;
          if (metadata.creationTime && !Number.isNaN(Date.parse(metadata.creationTime))) {
            item.capturedAt = new Date(metadata.creationTime).toISOString();
          }
          const cacheDir = path.join(this.store.previewsDir, job.id, item.id);
          item.previewPaths = await this.dependencies.createPreviews(item, cacheDir);
          item.analysis = await this.dependencies.analyzePreviews(item.previewPaths);
          const identifier = await this.dependencies.computeIdentifier(item.sourcePath);
          item.proposedName = renderProposedName({
            date: formatDate(item.capturedAt),
            title: item.analysis.title,
            identifier,
            extension: item.extension,
          });
          delete item.error;
        } catch (error) {
          item.error = error instanceof Error ? error.message : String(error);
        }
      }
      const proposedItems = job.items.filter((item): item is MediaItem & { proposedName: string } => Boolean(item.proposedName));
      const allocated = allocateUniqueNames(proposedItems.map((item) => item.proposedName));
      proposedItems.forEach((item, index) => {
        item.proposedName = allocated[index]!;
      });
      job.status = "ready";
      await this.persistJobChange(job);
      return job;
    });
  }

  async getJob(jobId: string): Promise<Job> {
    return this.store.loadJob(jobId);
  }

  async getJobStatus(jobId: string): Promise<Record<string, unknown>> {
    const job = await this.store.loadJob(jobId);
    return {
      jobId: job.id,
      status: job.status,
      revision: job.revision,
      itemCount: job.items.length,
      selectedCount: job.items.filter((item) => item.selected).length,
      errorCount: job.items.filter((item) => item.error).length,
      error: job.error,
      archive: job.archive,
    };
  }

  async startMaterialArchive(jobId: string): Promise<ArchiveProgress> {
    const active = this.archiveTasks.get(jobId);
    if (active) {
      const job = await this.store.loadJob(jobId);
      if (!job.archive) throw new Error("Archive task is active without persisted progress");
      return job.archive;
    }

    const setup = await this.dependencies.getOllamaStatus();
    if (!setup.serviceReady || !setup.modelReady) {
      throw new Error(setup.guidance ?? `Ollama model ${setup.model} is not ready`);
    }

    return this.withJobLock(jobId, async () => {
      const existingTask = this.archiveTasks.get(jobId);
      const job = await this.store.loadJob(jobId);
      if (existingTask) {
        if (!job.archive) throw new Error("Archive task is active without persisted progress");
        return job.archive;
      }
      if (job.status !== "ready") throw new Error("ChatCut archive requires a ready naming job");
      if (job.archive?.status === "ready") return job.archive;

      const totalSamples = job.items.reduce((total, item) => total + plannedSampleCount(item), 0);
      job.archive = {
        status: "queued",
        schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
        completedItems: 0,
        totalItems: job.items.length,
        completedSamples: 0,
        totalSamples,
        itemErrors: [],
      };
      await this.persistJobChange(job);

      const task = this.generateMaterialArchive(jobId, setup.model)
        .catch(async (error) => {
          await this.failMaterialArchive(jobId, error);
        })
        .finally(() => {
          this.archiveTasks.delete(jobId);
        });
      this.archiveTasks.set(jobId, task);
      return job.archive;
    });
  }

  async updateJob(jobId: string, revision: number, edits: JobItemEdit[]): Promise<Job> {
    return this.withJobLock(jobId, async () => {
      const job = await this.store.loadJob(jobId);
      this.assertRevision(job, revision);
      const editsById = new Map(edits.map((edit) => [edit.id, edit]));
      for (const editId of editsById.keys()) {
        if (!job.items.some((item) => item.id === editId)) throw new Error(`Unknown item: ${editId}`);
      }
      for (const item of job.items) {
        const edit = editsById.get(item.id);
        if (!edit) continue;
        item.selected = edit.selected;
        if (edit.proposedName !== undefined) item.proposedName = edit.proposedName;
      }
      await this.persistJobChange(job);
      return job;
    });
  }

  async applyJob(jobId: string, revision: number): Promise<{ job: Job; transaction: RenameTransaction }> {
    return this.withJobLock(jobId, async () => {
      const job = await this.store.loadJob(jobId);
      this.assertRevision(job, revision);
      if (job.status !== "ready") throw new Error("Only a ready job can be applied");
      const transaction = await this.dependencies.prepareTransaction(job);
      await this.dependencies.applyTransaction(transaction, this.store);
      job.status = "applied";
      job.transactionId = transaction.id;
      await this.persistJobChange(job);
      return { job, transaction };
    });
  }

  async undoTransaction(transactionId: string, revision: number): Promise<{ job: Job; transaction: RenameTransaction }> {
    const existing = await this.store.loadTransaction(transactionId);
    return this.withJobLock(existing.jobId, async () => {
      const job = await this.store.loadJob(existing.jobId);
      this.assertRevision(job, revision);
      if (job.transactionId !== transactionId || job.status !== "applied") throw new Error("Transaction is not active for this job");
      const transaction = await this.dependencies.undoTransaction(transactionId, this.store);
      job.status = "ready";
      delete job.transactionId;
      await this.persistJobChange(job);
      return { job, transaction };
    });
  }

  async verifyReviewToken(jobId: string, token: string): Promise<boolean> {
    const job = await this.store.loadJob(jobId);
    const supplied = Buffer.from(hashToken(token), "hex");
    const expected = Buffer.from(job.reviewTokenHash, "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  async getReviewToken(jobId: string): Promise<{ token: string; job: Job }> {
    const existing = this.reviewTokens.get(jobId);
    if (existing) return { token: existing, job: await this.store.loadJob(jobId) };
    return this.withJobLock(jobId, async () => {
      const job = await this.store.loadJob(jobId);
      const token = newReviewToken();
      job.reviewTokenHash = hashToken(token);
      await this.persistJobChange(job);
      this.reviewTokens.set(jobId, token);
      return { token, job };
    });
  }

  async setupStatus(): Promise<SetupStatus> {
    const [ffmpegReady, ffprobeReady, ollama] = await Promise.all([
      this.commandReady("ffmpeg"),
      this.commandReady("ffprobe"),
      this.dependencies.getOllamaStatus(),
    ]);
    const guidance: string[] = [];
    if (!ffmpegReady || !ffprobeReady) guidance.push("Install FFmpeg on macOS with: brew install ffmpeg");
    if (ollama.guidance) guidance.push(ollama.guidance);
    return { ffmpegReady, ffprobeReady, ollama, guidance };
  }

  async pullModel(onProgress: (progress: PullProgress) => void): Promise<void> {
    const status = await this.dependencies.getOllamaStatus();
    if (!status.serviceReady) throw new Error(status.guidance ?? "Ollama service is not running");
    await this.dependencies.pullModel(onProgress);
  }

  private async generateMaterialArchive(jobId: string, model: string): Promise<void> {
    await this.updateArchive(jobId, (archive) => {
      archive.status = "analyzing";
      archive.completedItems = 0;
      archive.completedSamples = 0;
      delete archive.error;
      archive.itemErrors = [];
      delete archive.manifestPath;
      delete archive.summaryPath;
    });
    const job = await this.store.loadJob(jobId);
    const manifestItems: MaterialArchiveManifestItem[] = [];
    const itemArchives: MaterialItemArchive[] = [];

    for (const item of job.items) {
      try {
        await assertCurrentFingerprint(item);
        const criteria = {
          sourcePath: item.sourcePath,
          fingerprint: item.fingerprint,
          model,
          samplingVersion: MATERIAL_SAMPLING_VERSION,
        } as const;
        let itemArchive = await this.archiveStore.loadReusableItem(job.id, item.id, criteria);
        if (!itemArchive) {
          const frames = await this.dependencies.extractMaterialFrames(item, this.archiveStore.frameDirectory(job.id, item.id));
          const observations = await this.dependencies.analyzeMaterialFrames(frames);
          itemArchive = MaterialItemArchiveSchema.parse({
            schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
            samplingVersion: MATERIAL_SAMPLING_VERSION,
            jobId: job.id,
            itemId: item.id,
            originalName: item.originalName,
            sourcePath: item.sourcePath,
            kind: item.kind,
            durationSeconds: item.durationSeconds,
            capturedAt: item.capturedAt,
            fingerprint: item.fingerprint,
            identifier: await this.dependencies.computeIdentifier(item.sourcePath),
            model,
            generatedAt: new Date().toISOString(),
            visualCoverage: "sampled",
            audioAnalyzed: false,
            transcriptIncluded: false,
            observations,
          });
          await this.archiveStore.saveItem(itemArchive);
        }
        itemArchives.push(itemArchive);
        manifestItems.push({
          itemId: item.id,
          originalName: item.originalName,
          sourcePath: item.sourcePath,
          kind: item.kind,
          ...(item.durationSeconds === undefined ? {} : { durationSeconds: item.durationSeconds }),
          capturedAt: item.capturedAt,
          fingerprint: item.fingerprint,
          identifier: itemArchive.identifier,
          analysisPath: this.archiveStore.itemPath(job.id, item.id),
          frameDirectory: this.archiveStore.frameDirectory(job.id, item.id),
          sampleCount: itemArchive.observations.length,
          status: "ready",
        });
        await this.updateArchive(jobId, (archive) => {
          archive.completedItems += 1;
          archive.completedSamples += itemArchive!.observations.length;
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        manifestItems.push({
          itemId: item.id,
          originalName: item.originalName,
          sourcePath: item.sourcePath,
          kind: item.kind,
          ...(item.durationSeconds === undefined ? {} : { durationSeconds: item.durationSeconds }),
          capturedAt: item.capturedAt,
          fingerprint: item.fingerprint,
          sampleCount: 0,
          status: "failed",
          error: errorMessage,
        });
        await this.updateArchive(jobId, (archive) => {
          archive.completedItems += 1;
          archive.itemErrors ??= [];
          archive.itemErrors.push({ itemId: item.id, originalName: item.originalName, error: errorMessage });
        });
      }
    }

    const successfulItemCount = manifestItems.filter((item) => item.status === "ready").length;
    const failedItemCount = manifestItems.length - successfulItemCount;
    const manifest = MaterialArchiveManifestSchema.parse({
      schemaId: MATERIAL_ARCHIVE_SCHEMA_ID,
      jobId: job.id,
      sourceFolder: job.folderPath,
      generatedAt: new Date().toISOString(),
      model,
      sampling: MATERIAL_SAMPLING,
      visualCoverage: "sampled",
      audioAnalyzed: false,
      transcriptIncluded: false,
      itemCount: manifestItems.length,
      successfulItemCount,
      failedItemCount,
      totalSampleCount: itemArchives.reduce((total, item) => total + item.observations.length, 0),
      items: manifestItems,
    });
    const manifestPath = await this.archiveStore.saveManifest(manifest);
    const summaryPath = await this.archiveStore.saveSummary(job.id, renderMaterialArchiveMarkdown(manifest, itemArchives));
    await this.updateArchive(jobId, (archive) => {
      archive.status = failedItemCount === 0 ? "ready" : successfulItemCount === 0 ? "failed" : "partial";
      archive.manifestPath = manifestPath;
      archive.summaryPath = summaryPath;
      if (failedItemCount > 0) archive.error = `${failedItemCount} material item(s) failed`;
      else delete archive.error;
    });
  }

  private async updateArchive(jobId: string, update: (archive: ArchiveProgress) => void): Promise<void> {
    await this.withJobLock(jobId, async () => {
      const job = await this.store.loadJob(jobId);
      if (!job.archive) throw new Error("Archive progress is missing");
      update(job.archive);
      await this.persistJobChange(job);
    });
  }

  private async failMaterialArchive(jobId: string, error: unknown): Promise<void> {
    await this.updateArchive(jobId, (archive) => {
      archive.status = "failed";
      archive.error = error instanceof Error ? error.message : String(error);
    }).catch(() => undefined);
  }

  private async commandReady(command: string): Promise<boolean> {
    try {
      await execFileAsync(command, ["-version"], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  private assertRevision(job: Job, revision: number): void {
    if (job.revision !== revision) throw new Error(`Stale revision: expected ${job.revision}, received ${revision}`);
  }

  private async persistJobChange(job: Job): Promise<void> {
    job.revision += 1;
    job.updatedAt = new Date().toISOString();
    await this.store.saveJob(job);
  }

  private async withJobLock<T>(jobId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(jobId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    this.queues.set(jobId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.queues.get(jobId) === queued) this.queues.delete(jobId);
    }
  }
}

function plannedSampleCount(item: MediaItem): number {
  if (item.kind === "image") return 1;
  if (!item.durationSeconds || item.durationSeconds <= 0) return 0;
  return computeMaterialSampleTimestamps(item.durationSeconds).length;
}

async function assertCurrentFingerprint(item: MediaItem): Promise<void> {
  const stats = await lstat(item.sourcePath);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`Source is no longer a regular file: ${item.originalName}`);
  if (stats.size !== item.fingerprint.size || stats.mtimeMs !== item.fingerprint.mtimeMs) {
    throw new Error(`Source fingerprint changed: ${item.originalName}`);
  }
}
