import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import {
  MATERIAL_SAMPLING_VERSION,
  MaterialArchiveManifestSchema,
  MaterialItemArchiveSchema,
  type MaterialArchiveManifest,
  type MaterialItemArchive,
} from "./material-archive.js";
import type { JsonStore } from "./store.js";
import type { FileFingerprint } from "./types.js";

export interface ReusableItemCriteria {
  sourcePath: string;
  fingerprint: FileFingerprint;
  model: string;
  samplingVersion: typeof MATERIAL_SAMPLING_VERSION;
}

export class MaterialArchiveStore {
  constructor(private readonly store: JsonStore) {}

  jobDirectory(jobId: string): string {
    return path.join(this.store.archivesDir, assertStoreId(jobId));
  }

  itemsDirectory(jobId: string): string {
    return path.join(this.jobDirectory(jobId), "items");
  }

  frameDirectory(jobId: string, itemId: string): string {
    return path.join(this.jobDirectory(jobId), "frames", assertStoreId(itemId));
  }

  itemPath(jobId: string, itemId: string): string {
    return path.join(this.itemsDirectory(jobId), `${assertStoreId(itemId)}.json`);
  }

  manifestPath(jobId: string): string {
    return path.join(this.jobDirectory(jobId), "manifest.json");
  }

  summaryPath(jobId: string): string {
    return path.join(this.jobDirectory(jobId), "summary.md");
  }

  async saveItem(item: MaterialItemArchive): Promise<string> {
    const validated = MaterialItemArchiveSchema.parse(item);
    const targetPath = this.itemPath(validated.jobId, validated.itemId);
    await this.atomicWrite(targetPath, `${JSON.stringify(validated, null, 2)}\n`);
    return targetPath;
  }

  async loadReusableItem(
    jobId: string,
    itemId: string,
    criteria: ReusableItemCriteria,
  ): Promise<MaterialItemArchive | undefined> {
    try {
      const item = MaterialItemArchiveSchema.parse(JSON.parse(await readFile(this.itemPath(jobId, itemId), "utf8")));
      const matches = item.sourcePath === criteria.sourcePath
        && item.fingerprint.size === criteria.fingerprint.size
        && item.fingerprint.mtimeMs === criteria.fingerprint.mtimeMs
        && item.model === criteria.model
        && item.samplingVersion === criteria.samplingVersion;
      return matches ? item : undefined;
    } catch {
      return undefined;
    }
  }

  async saveManifest(manifest: MaterialArchiveManifest): Promise<string> {
    const validated = MaterialArchiveManifestSchema.parse(manifest);
    const targetPath = this.manifestPath(validated.jobId);
    await this.atomicWrite(targetPath, `${JSON.stringify(validated, null, 2)}\n`);
    return targetPath;
  }

  async saveSummary(jobId: string, markdown: string): Promise<string> {
    const targetPath = this.summaryPath(jobId);
    await this.atomicWrite(targetPath, markdown);
    return targetPath;
  }

  private async atomicWrite(targetPath: string, content: string): Promise<void> {
    await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
      await handle.close();
      await rename(temporaryPath, targetPath);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function assertStoreId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid archive identifier");
  return id;
}
