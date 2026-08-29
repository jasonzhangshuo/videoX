import { rename as fsRename } from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { scanFolder } from "./scanner.js";
import { JsonStore } from "./store.js";
import { applyTransaction, prepareTransaction, undoTransaction } from "./transactions.js";
import type { Job } from "./types.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function createJob(root: string, proposals: Record<string, string>): Promise<Job> {
  const items = (await scanFolder(root)).map((item) => ({
    ...item,
    proposedName: proposals[item.originalName],
  }));
  const now = new Date().toISOString();
  return {
    id: "job-1",
    folderPath: root,
    status: "ready",
    revision: 1,
    reviewTokenHash: "0".repeat(64),
    items,
    createdAt: now,
    updatedAt: now,
  };
}

describe("rename transactions", () => {
  it("applies and undoes a swap safely", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-tx-swap-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-tx-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "a.jpg"), "A");
    await writeFile(join(root, "b.jpg"), "B");
    const store = new JsonStore(dataDir);
    const transaction = await prepareTransaction(await createJob(root, { "a.jpg": "b.jpg", "b.jpg": "a.jpg" }));

    await applyTransaction(transaction, store);
    expect(await readFile(join(root, "a.jpg"), "utf8")).toBe("B");
    expect(await readFile(join(root, "b.jpg"), "utf8")).toBe("A");

    await undoTransaction(transaction.id, store);
    expect(await readFile(join(root, "a.jpg"), "utf8")).toBe("A");
    expect(await readFile(join(root, "b.jpg"), "utf8")).toBe("B");
  });

  it("rolls every staged file back when a final rename fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-tx-rollback-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-tx-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "a.jpg"), "A");
    await writeFile(join(root, "b.jpg"), "B");
    const store = new JsonStore(dataDir);
    const transaction = await prepareTransaction(await createJob(root, { "a.jpg": "one.jpg", "b.jpg": "two.jpg" }));
    let renameCalls = 0;

    await expect(applyTransaction(transaction, store, {
      rename: async (source, target) => {
        renameCalls += 1;
        if (renameCalls === 3) throw new Error("injected final-phase failure");
        await fsRename(source, target);
      },
    })).rejects.toThrow("injected final-phase failure");

    expect(await readFile(join(root, "a.jpg"), "utf8")).toBe("A");
    expect(await readFile(join(root, "b.jpg"), "utf8")).toBe("B");
    expect((await readdir(root)).some((name) => name.includes(".videox-"))).toBe(false);
    expect((await store.loadTransaction(transaction.id)).status).toBe("failed");
  });

  it("refuses undo after an applied target changes externally", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-tx-changed-"));
    const dataDir = await mkdtemp(join(tmpdir(), "videox-tx-data-"));
    temporaryFolders.push(root, dataDir);
    await writeFile(join(root, "a.jpg"), "original");
    const store = new JsonStore(dataDir);
    const transaction = await prepareTransaction(await createJob(root, { "a.jpg": "renamed.jpg" }));
    await applyTransaction(transaction, store);
    await writeFile(join(root, "renamed.jpg"), "externally changed bytes");

    await expect(undoTransaction(transaction.id, store)).rejects.toThrow("fingerprint");
    expect(await readFile(join(root, "renamed.jpg"), "utf8")).toBe("externally changed bytes");
  });
});
