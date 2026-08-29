import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { JsonStore } from "./store.js";
import type { Job } from "./types.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("JsonStore", () => {
  it("round-trips validated jobs without leaving a temporary file", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "videox-store-"));
    temporaryFolders.push(dataDir);
    const store = new JsonStore(dataDir);
    const now = new Date().toISOString();
    const job: Job = {
      id: "job-1",
      folderPath: "/tmp/media",
      status: "scanned",
      revision: 0,
      reviewTokenHash: "0".repeat(64),
      items: [],
      createdAt: now,
      updatedAt: now,
    };

    await store.saveJob(job);

    expect(await store.loadJob(job.id)).toEqual(job);
    expect((await readdir(join(dataDir, "jobs"))).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});
