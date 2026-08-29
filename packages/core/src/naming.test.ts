import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { allocateUniqueNames, computeIdentifier, renderProposedName } from "./naming.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("deterministic naming", () => {
  it("renders the default template and allocates collisions", () => {
    const name = renderProposedName({
      date: "20260829",
      title: "海边:日落",
      identifier: "a1b2c3d4",
      extension: ".MOV",
    });

    expect(name).toBe("20260829_海边_日落_a1b2c3d4.mov");
    expect(allocateUniqueNames([name, name])).toEqual([name, "20260829_海边_日落_a1b2c3d4_02.mov"]);
  });

  it("computes a stable eight-character sampled identifier", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-name-"));
    temporaryFolders.push(root);
    const filePath = join(root, "sample.bin");
    await writeFile(filePath, "same bytes");

    const first = await computeIdentifier(filePath);
    const second = await computeIdentifier(filePath);

    expect(first).toMatch(/^[a-f0-9]{8}$/);
    expect(second).toBe(first);
  });
});
