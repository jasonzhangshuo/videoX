import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function createMediaFixtures(folder: string): Promise<{ imagePath: string; videoPath: string }> {
  const imagePath = join(folder, "original.jpg");
  const videoPath = join(folder, "original.mp4");
  await execFileAsync("ffmpeg", [
    "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=teal:s=320x240", "-frames:v", "1", imagePath,
  ]);
  await execFileAsync("ffmpeg", [
    "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=2", "-pix_fmt", "yuv420p", videoPath,
  ]);
  return { imagePath, videoPath };
}

export async function sha256(filePath: string): Promise<string> {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}
