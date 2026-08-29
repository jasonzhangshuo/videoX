import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { assertDirectChild, isSupportedMedia } from "./paths.js";
import type { MediaItem, MediaKind } from "./types.js";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".mkv"]);

export async function scanFolder(folderPath: string): Promise<MediaItem[]> {
  const folder = path.resolve(folderPath);
  const entries = await readdir(folder, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && isSupportedMedia(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));

  return Promise.all(
    filenames.map(async (originalName) => {
      const sourcePath = assertDirectChild(folder, path.join(folder, originalName));
      const stats = await lstat(sourcePath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error(`Unsupported filesystem entry: ${originalName}`);
      }
      const extension = path.extname(originalName).toLowerCase();
      const kind: MediaKind = VIDEO_EXTENSIONS.has(extension) ? "video" : "image";
      const captureTime = stats.birthtimeMs > 0 ? stats.birthtime : stats.mtime;
      return {
        id: randomUUID(),
        sourcePath,
        originalName,
        extension,
        kind,
        fingerprint: { size: stats.size, mtimeMs: stats.mtimeMs },
        capturedAt: captureTime.toISOString(),
        previewPaths: [],
        selected: true,
      };
    }),
  );
}
