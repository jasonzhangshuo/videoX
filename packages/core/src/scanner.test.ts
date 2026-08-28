import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { scanFolder } from "./scanner.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("scanFolder", () => {
  it("returns supported direct files and ignores nested files and symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-scan-"));
    temporaryFolders.push(root);
    await writeFile(join(root, "photo.JPG"), "image");
    await writeFile(join(root, "notes.txt"), "not media");
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "hidden.mov"), "video");
    await symlink(join(root, "photo.JPG"), join(root, "alias.jpg"));

    const items = await scanFolder(root);

    expect(items.map((item) => item.originalName)).toEqual(["photo.JPG"]);
    expect(items[0]).toMatchObject({ extension: ".jpg", kind: "image", selected: true, previewPaths: [] });
  });
});
