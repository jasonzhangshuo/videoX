import path from "node:path";

const SUPPORTED_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".heic",
  ".mp4",
  ".mov",
  ".m4v",
  ".mkv",
]);

export function isSupportedMedia(filePath: string): boolean {
  return SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function assertDirectChild(folderPath: string, candidatePath: string): string {
  const folder = path.resolve(folderPath);
  const candidate = path.resolve(candidatePath);
  if (path.dirname(candidate) !== folder) {
    throw new Error("Path must be a direct child of the job folder");
  }
  return candidate;
}

export function sanitizeFilenameStem(input: string): string {
  const value = input
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, "_")
    .replace(/[\s_]+/g, "_")
    .replace(/^[. _]+|[. _]+$/g, "");
  if (!value || value === "." || value === "..") {
    throw new Error("Filename is empty after sanitization");
  }
  return [...value].slice(0, 80).join("");
}
