import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { createPreviews, probeMedia } from "./ffmpeg.js";
import { scanFolder } from "./scanner.js";

const execFileAsync = promisify(execFile);
const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("FFmpeg media adapter", () => {
  it("probes duration and extracts three representative video frames", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-ffmpeg-"));
    temporaryFolders.push(root);
    const videoPath = join(root, "clip.mp4");
    const cacheDir = join(root, "cache");
    await execFileAsync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x240:d=2",
      "-pix_fmt",
      "yuv420p",
      videoPath,
    ]);

    const metadata = await probeMedia(videoPath);
    const [videoItem] = await scanFolder(root);
    const previews = await createPreviews(videoItem!, cacheDir);

    expect(metadata.durationSeconds).toBeGreaterThan(1.9);
    expect(metadata.width).toBe(320);
    expect(previews).toHaveLength(3);
    for (const preview of previews) {
      expect((await readFile(preview)).byteLength).toBeGreaterThan(0);
    }
  });
});
