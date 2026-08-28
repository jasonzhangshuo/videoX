import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { MediaItem } from "./types.js";

const execFileAsync = promisify(execFile);

export interface MediaMetadata {
  durationSeconds?: number;
  width?: number;
  height?: number;
  creationTime?: string;
}

interface FFprobeOutput {
  format?: {
    duration?: string;
    tags?: Record<string, string>;
  };
  streams?: Array<{
    codec_type?: string;
    width?: number;
    height?: number;
    tags?: Record<string, string>;
  }>;
}

export async function probeMedia(filePath: string): Promise<MediaMetadata> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as FFprobeOutput;
  const videoStream = parsed.streams?.find((stream) => stream.codec_type === "video");
  const duration = Number.parseFloat(parsed.format?.duration ?? "");
  const creationTime = videoStream?.tags?.creation_time ?? parsed.format?.tags?.creation_time;
  return {
    ...(Number.isFinite(duration) ? { durationSeconds: duration } : {}),
    ...(videoStream?.width === undefined ? {} : { width: videoStream.width }),
    ...(videoStream?.height === undefined ? {} : { height: videoStream.height }),
    ...(creationTime === undefined ? {} : { creationTime }),
  };
}

export async function createPreviews(item: MediaItem, cacheDir: string): Promise<string[]> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const scaleFilter = "scale=min(1280\\,iw):-2";
  if (item.kind === "image") {
    const output = path.join(cacheDir, `${item.id}-image.jpg`);
    await execFileAsync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-i",
      item.sourcePath,
      "-frames:v",
      "1",
      "-vf",
      scaleFilter,
      output,
    ]);
    return [output];
  }

  const metadata = await probeMedia(item.sourcePath);
  if (!metadata.durationSeconds || metadata.durationSeconds <= 0) {
    throw new Error(`Video duration is unavailable: ${item.originalName}`);
  }
  const timestamps = [...new Set([0.15, 0.5, 0.85].map((ratio) => (metadata.durationSeconds! * ratio).toFixed(3)))];
  const outputs: string[] = [];
  for (const [index, timestamp] of timestamps.entries()) {
    const output = path.join(cacheDir, `${item.id}-frame-${index + 1}.jpg`);
    await execFileAsync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-ss",
      timestamp,
      "-i",
      item.sourcePath,
      "-frames:v",
      "1",
      "-vf",
      scaleFilter,
      output,
    ]);
    outputs.push(output);
  }
  return outputs;
}
