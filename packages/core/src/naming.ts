import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";

import { sanitizeFilenameStem } from "./paths.js";

const SAMPLE_BYTES = 1024 * 1024;

export async function computeIdentifier(filePath: string): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const stats = await handle.stat();
    const firstSize = Math.min(SAMPLE_BYTES, stats.size);
    const lastSize = Math.min(SAMPLE_BYTES, stats.size);
    const first = Buffer.alloc(firstSize);
    const last = Buffer.alloc(lastSize);
    if (firstSize > 0) await handle.read(first, 0, firstSize, 0);
    if (lastSize > 0) await handle.read(last, 0, lastSize, Math.max(0, stats.size - lastSize));
    return createHash("sha256")
      .update(String(stats.size))
      .update(first)
      .update(last)
      .digest("hex")
      .slice(0, 8);
  } finally {
    await handle.close();
  }
}

export interface ProposedNameParts {
  date: string;
  title: string;
  identifier: string;
  extension: string;
}

export function renderProposedName(parts: ProposedNameParts): string {
  const title = [...parts.title.trim().normalize("NFC")].slice(0, 40).join("");
  const stem = sanitizeFilenameStem(`${parts.date}_${title}_${parts.identifier}`);
  const extension = parts.extension.toLowerCase();
  if (!/^\.[a-z0-9]+$/.test(extension)) throw new Error("Invalid media extension");
  return `${stem}${extension}`;
}

export function allocateUniqueNames(names: string[]): string[] {
  const allocated = new Set<string>();
  return names.map((name) => {
    const parsed = path.parse(name);
    let candidate = name;
    let sequence = 2;
    while (allocated.has(candidate.normalize("NFC").toLocaleLowerCase("en-US"))) {
      candidate = `${parsed.name}_${String(sequence).padStart(2, "0")}${parsed.ext}`;
      sequence += 1;
    }
    allocated.add(candidate.normalize("NFC").toLocaleLowerCase("en-US"));
    return candidate;
  });
}
