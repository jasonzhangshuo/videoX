import { randomUUID } from "node:crypto";
import { access, lstat, realpath, rename as fsRename } from "node:fs/promises";
import path from "node:path";

import { assertDirectChild, sanitizeFilenameStem } from "./paths.js";
import { JsonStore } from "./store.js";
import type { FileFingerprint, Job, RenameOperation, RenameTransaction } from "./types.js";

export interface TransactionFileSystem {
  rename(sourcePath: string, targetPath: string): Promise<void>;
}

const defaultFileSystem: TransactionFileSystem = { rename: fsRename };

function pathKey(filePath: string): string {
  return path.resolve(filePath).normalize("NFC").toLocaleLowerCase("en-US");
}

function assertSafeTargetName(name: string, expectedExtension: string): void {
  if (path.basename(name) !== name || name === "." || name === "..") {
    throw new Error("Target filename must be a direct filename");
  }
  const parsed = path.parse(name);
  if (parsed.ext.toLowerCase() !== expectedExtension.toLowerCase()) {
    throw new Error("Target extension must match the source extension");
  }
  if (sanitizeFilenameStem(parsed.name) !== parsed.name.normalize("NFC")) {
    throw new Error("Target filename contains unsafe or unnormalized characters");
  }
}

function sameFingerprint(actual: FileFingerprint, expected: FileFingerprint): boolean {
  return actual.size === expected.size && actual.mtimeMs === expected.mtimeMs;
}

async function fingerprintAndAssertRegular(filePath: string, expected: FileFingerprint): Promise<void> {
  const stats = await lstat(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`Path is not a regular file: ${filePath}`);
  if (!sameFingerprint({ size: stats.size, mtimeMs: stats.mtimeMs }, expected)) {
    throw new Error(`File fingerprint changed: ${filePath}`);
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function temporaryPath(operation: RenameOperation, transactionId: string, index: number, undo = false): string {
  const marker = undo ? "undo-" : "";
  return path.join(
    path.dirname(operation.sourcePath),
    `.${path.basename(operation.sourcePath)}.videox-${marker}${transactionId}-${index}.tmp`,
  );
}

export async function prepareTransaction(job: Job): Promise<RenameTransaction> {
  const operations = job.items
    .filter((item) => item.selected)
    .map((item) => {
      if (!item.proposedName) throw new Error(`Selected item has no proposed filename: ${item.originalName}`);
      assertSafeTargetName(item.proposedName, item.extension);
      return {
        itemId: item.id,
        sourcePath: assertDirectChild(job.folderPath, item.sourcePath),
        targetPath: assertDirectChild(job.folderPath, path.join(job.folderPath, item.proposedName)),
        fingerprint: item.fingerprint,
      };
    });
  if (operations.length === 0) throw new Error("No selected rename operations");
  const targetKeys = operations.map((operation) => pathKey(operation.targetPath));
  if (new Set(targetKeys).size !== targetKeys.length) throw new Error("Duplicate target filenames");
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    jobId: job.id,
    status: "prepared",
    operations,
    stagedOperationIds: [],
    completedOperationIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

async function preflightApply(transaction: RenameTransaction): Promise<void> {
  if (transaction.status !== "prepared") throw new Error("Transaction is not prepared");
  const sourceKeys = new Set(transaction.operations.map((operation) => pathKey(operation.sourcePath)));
  const targetKeys = transaction.operations.map((operation) => pathKey(operation.targetPath));
  if (new Set(targetKeys).size !== targetKeys.length) throw new Error("Duplicate target filenames");
  const lexicalFolder = path.dirname(transaction.operations[0]!.sourcePath);
  const resolvedFolder = await realpath(lexicalFolder);
  for (const [index, operation] of transaction.operations.entries()) {
    assertDirectChild(lexicalFolder, operation.sourcePath);
    assertDirectChild(lexicalFolder, operation.targetPath);
    const resolvedSource = await realpath(operation.sourcePath);
    assertDirectChild(resolvedFolder, resolvedSource);
    await fingerprintAndAssertRegular(operation.sourcePath, operation.fingerprint);
    if (!sourceKeys.has(pathKey(operation.targetPath)) && await exists(operation.targetPath)) {
      throw new Error(`Target already exists: ${operation.targetPath}`);
    }
    const temp = temporaryPath(operation, transaction.id, index);
    assertDirectChild(lexicalFolder, temp);
    if (await exists(temp)) throw new Error(`Temporary path already exists: ${temp}`);
  }
}

async function saveProgress(store: JsonStore, transaction: RenameTransaction): Promise<void> {
  transaction.updatedAt = new Date().toISOString();
  await store.saveTransaction(transaction);
}

async function journaledRename(
  store: JsonStore,
  transaction: RenameTransaction,
  fileSystem: TransactionFileSystem,
  phase: NonNullable<RenameTransaction["pendingOperation"]>["phase"],
  operation: RenameOperation,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  transaction.pendingOperation = { phase, itemId: operation.itemId };
  await saveProgress(store, transaction);
  await fileSystem.rename(sourcePath, targetPath);
  delete transaction.pendingOperation;
}

export async function applyTransaction(
  transaction: RenameTransaction,
  store: JsonStore,
  fileSystem: TransactionFileSystem = defaultFileSystem,
): Promise<RenameTransaction> {
  await preflightApply(transaction);
  await store.saveTransaction(transaction);
  transaction.status = "applying";
  await saveProgress(store, transaction);
  try {
    for (const [index, operation] of transaction.operations.entries()) {
      await journaledRename(store, transaction, fileSystem, "stage", operation, operation.sourcePath, temporaryPath(operation, transaction.id, index));
      transaction.stagedOperationIds.push(operation.itemId);
      await saveProgress(store, transaction);
    }
    for (const [index, operation] of transaction.operations.entries()) {
      await journaledRename(store, transaction, fileSystem, "finalize", operation, temporaryPath(operation, transaction.id, index), operation.targetPath);
      transaction.completedOperationIds.push(operation.itemId);
      await saveProgress(store, transaction);
    }
    transaction.status = "applied";
    await saveProgress(store, transaction);
    return transaction;
  } catch (error) {
    transaction.status = "rolling_back";
    transaction.error = error instanceof Error ? error.message : String(error);
    delete transaction.pendingOperation;
    await saveProgress(store, transaction);
    try {
      for (let index = transaction.operations.length - 1; index >= 0; index -= 1) {
        const operation = transaction.operations[index]!;
        if (!transaction.completedOperationIds.includes(operation.itemId)) continue;
        await journaledRename(store, transaction, fileSystem, "rollback", operation, operation.targetPath, temporaryPath(operation, transaction.id, index));
      }
      for (let index = transaction.operations.length - 1; index >= 0; index -= 1) {
        const operation = transaction.operations[index]!;
        if (!transaction.stagedOperationIds.includes(operation.itemId)) continue;
        await journaledRename(store, transaction, fileSystem, "rollback", operation, temporaryPath(operation, transaction.id, index), operation.sourcePath);
      }
    } catch (rollbackError) {
      transaction.error = `${transaction.error}; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
    }
    transaction.status = "failed";
    delete transaction.pendingOperation;
    await saveProgress(store, transaction);
    throw error;
  }
}

async function preflightUndo(transaction: RenameTransaction): Promise<void> {
  if (transaction.status !== "applied") throw new Error("Only an applied transaction can be undone");
  const targetKeys = new Set(transaction.operations.map((operation) => pathKey(operation.targetPath)));
  for (const [index, operation] of transaction.operations.entries()) {
    await fingerprintAndAssertRegular(operation.targetPath, operation.fingerprint);
    if (!targetKeys.has(pathKey(operation.sourcePath)) && await exists(operation.sourcePath)) {
      throw new Error(`Original path is occupied: ${operation.sourcePath}`);
    }
    const temp = temporaryPath(operation, transaction.id, index, true);
    if (await exists(temp)) throw new Error(`Temporary path already exists: ${temp}`);
  }
}

export async function undoTransaction(
  transactionId: string,
  store: JsonStore,
  fileSystem: TransactionFileSystem = defaultFileSystem,
): Promise<RenameTransaction> {
  const transaction = await store.loadTransaction(transactionId);
  await preflightUndo(transaction);
  transaction.status = "rolling_back";
  transaction.stagedOperationIds = [];
  transaction.completedOperationIds = [];
  delete transaction.error;
  await saveProgress(store, transaction);
  try {
    for (const [index, operation] of transaction.operations.entries()) {
      await journaledRename(store, transaction, fileSystem, "undo_stage", operation, operation.targetPath, temporaryPath(operation, transaction.id, index, true));
      transaction.stagedOperationIds.push(operation.itemId);
      await saveProgress(store, transaction);
    }
    for (const [index, operation] of transaction.operations.entries()) {
      await journaledRename(store, transaction, fileSystem, "undo_finalize", operation, temporaryPath(operation, transaction.id, index, true), operation.sourcePath);
      transaction.completedOperationIds.push(operation.itemId);
      await saveProgress(store, transaction);
    }
    transaction.status = "undone";
    await saveProgress(store, transaction);
    return transaction;
  } catch (error) {
    transaction.status = "failed";
    transaction.error = error instanceof Error ? error.message : String(error);
    delete transaction.pendingOperation;
    await saveProgress(store, transaction);
    throw error;
  }
}
