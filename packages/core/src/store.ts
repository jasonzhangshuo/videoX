import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";

import { JobSchema, RenameTransactionSchema, type Job, type RenameTransaction } from "./types.js";

function assertStoreId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid store identifier");
  return id;
}

export class JsonStore {
  readonly dataDir: string;
  readonly jobsDir: string;
  readonly transactionsDir: string;
  readonly previewsDir: string;
  readonly archivesDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.jobsDir = path.join(this.dataDir, "jobs");
    this.transactionsDir = path.join(this.dataDir, "transactions");
    this.previewsDir = path.join(this.dataDir, "previews");
    this.archivesDir = path.join(this.dataDir, "archives");
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.jobsDir, { recursive: true, mode: 0o700 }),
      mkdir(this.transactionsDir, { recursive: true, mode: 0o700 }),
      mkdir(this.previewsDir, { recursive: true, mode: 0o700 }),
      mkdir(this.archivesDir, { recursive: true, mode: 0o700 }),
    ]);
  }

  async saveJob(job: Job): Promise<void> {
    await this.save(this.jobsDir, job.id, JobSchema, job);
  }

  async loadJob(id: string): Promise<Job> {
    return this.load(this.jobsDir, id, JobSchema);
  }

  async saveTransaction(transaction: RenameTransaction): Promise<void> {
    await this.save(this.transactionsDir, transaction.id, RenameTransactionSchema, transaction);
  }

  async loadTransaction(id: string): Promise<RenameTransaction> {
    return this.load(this.transactionsDir, id, RenameTransactionSchema);
  }

  private async save<T>(directory: string, id: string, schema: z.ZodType<T>, value: T): Promise<void> {
    await this.initialize();
    const validated = schema.parse(value);
    const targetPath = path.join(directory, `${assertStoreId(id)}.json`);
    const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      await rename(temporaryPath, targetPath);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async load<T>(directory: string, id: string, schema: z.ZodType<T>): Promise<T> {
    await this.initialize();
    const filePath = path.join(directory, `${assertStoreId(id)}.json`);
    const value = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return schema.parse(value);
  }
}
