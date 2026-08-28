# videoX V1 Design

**Date:** 2026-08-29

**Status:** Approved direction

## 1. Product goal

videoX is a local-first batch renaming assistant for images and videos. The V1 experience is:

1. The user tells Hermes which folder to inspect.
2. videoX scans supported media without changing files.
3. FFmpeg reads metadata and extracts representative video frames.
4. A local Qwen3.5 4B model describes the visual content.
5. videoX proposes structured names using `{date}_{title}_{identifier}`.
6. A local review page lets the user inspect thumbnails, edit names, select files, and explicitly apply the batch.
7. The user can undo a completed batch from the same review page.

V1 targets macOS on Apple Silicon. Its Node.js, React, FFmpeg, Ollama, and MCP boundaries must remain portable to Windows and Linux.

## 2. Fixed scope

### Included

- Top-level files in one user-selected folder; no recursive scan.
- Images: `.jpg`, `.jpeg`, `.png`, `.webp`, `.heic`.
- Videos: `.mp4`, `.mov`, `.m4v`, `.mkv`.
- Metadata extraction with `ffprobe`.
- Image thumbnails and three representative video frames at 15%, 50%, and 85% of duration.
- Local visual analysis through Ollama model `qwen3.5:4b`.
- Default filename template `{date}_{title}_{identifier}`.
- Chinese and Latin titles, filename sanitization, collision detection, manual editing, per-file selection.
- Explicit review-page confirmation before rename.
- Durable transaction journal and one-batch undo.
- Hermes installation through its official custom stdio MCP interface.

### Excluded

- Recursive folder watching or automatic background renaming.
- Audio transcription, face recognition, geolocation inference, cloud uploads, and cloud vision APIs.
- A bundled Electron shell or app-store distribution.
- Moving files between folders, changing extensions, or deleting files.
- Renaming from an MCP tool call without browser confirmation.
- Multi-user or remote network access.

## 3. Architecture

The repository is an npm workspace with three focused units:

- `packages/core`: media scanning, FFmpeg adapters, Ollama client, naming rules, plan validation, journaled apply, and undo.
- `apps/server`: one local Node.js process exposing a stdio MCP server and a token-protected HTTP API bound to `127.0.0.1`.
- `apps/review`: a Vite + React review interface served as static assets by `apps/server`.

Hermes launches `apps/server/dist/mcp.js` through stdio. The process must reserve stdout for MCP JSON-RPC and write diagnostics only to stderr. The HTTP listener uses `127.0.0.1:47831` by default and may select the next available port. Review URLs carry a high-entropy job token and the server rejects non-loopback hosts and invalid tokens.

## 4. Trust and mutation boundary

The MCP surface is intentionally non-destructive:

- `videox_setup_status()`: report FFmpeg, Ollama, and model readiness.
- `videox_scan_folder({ folderPath })`: create a read-only job for supported top-level files.
- `videox_analyze_job({ jobId })`: create thumbnails, extract representative frames, run local visual analysis, and generate proposals.
- `videox_review_job({ jobId })`: return the tokenized local review URL and proposal summary.
- `videox_job_status({ jobId })`: return progress and errors without file contents.

No MCP tool can apply or undo a rename. Mutations exist only behind these loopback HTTP actions:

- `POST /api/jobs/:jobId/apply`
- `POST /api/transactions/:transactionId/undo`

Both require the review token, the current revision, and an explicit `confirmed: true`. This makes the browser click—not an LLM tool call—the authorization event.

## 5. Data model

```ts
type MediaKind = "image" | "video";
type JobStatus = "scanned" | "analyzing" | "ready" | "applied" | "failed";

interface FileFingerprint {
  size: number;
  mtimeMs: number;
}

interface MediaItem {
  id: string;
  sourcePath: string;
  originalName: string;
  extension: string;
  kind: MediaKind;
  fingerprint: FileFingerprint;
  capturedAt: string;
  durationSeconds?: number;
  previewPaths: string[];
  analysis?: MediaAnalysis;
  proposedName?: string;
  selected: boolean;
  error?: string;
}

interface MediaAnalysis {
  title: string;
  subjects: string[];
  scene: string;
  confidence: number;
}

interface RenameOperation {
  itemId: string;
  sourcePath: string;
  targetPath: string;
  fingerprint: FileFingerprint;
}

interface RenameTransaction {
  id: string;
  jobId: string;
  status: "prepared" | "applying" | "applied" | "rolling_back" | "undone" | "failed";
  operations: RenameOperation[];
  completedOperationIds: string[];
  createdAt: string;
  updatedAt: string;
}
```

Job and transaction JSON files live under `${VIDEOX_DATA_DIR}` or `~/.videox` by default. Writes use temporary files followed by atomic rename. Cached previews live under the same data root and never beside user media.

## 6. Media analysis

`ffprobe` supplies duration, format tags, stream dimensions, and `creation_time`. The capture date priority is embedded `creation_time`, filesystem birth time, then modification time.

Images are resized to a maximum 1280-pixel edge before analysis. Videos produce frames at 15%, 50%, and 85% of duration. These are representative samples rather than codec I-frames because codec keyframes are compression artifacts and may not represent the content. Very short or malformed videos may yield fewer distinct frames and record a per-item warning.

The Ollama client calls `http://127.0.0.1:11434/api/chat` with model `qwen3.5:4b`, image data, and a strict JSON prompt. Qwen3.5 4B is a multimodal model in Ollama, approximately 3.4 GB in its Q4_K_M package, and is distributed under Apache-2.0. Analysis never leaves the machine. Invalid model output is parsed from the first JSON object, validated with Zod, retried once with a repair prompt, then surfaced as an item error.

If Ollama or the model is missing, scanning and review remain available, but analysis is blocked with exact setup guidance. The review page may trigger `ollama pull qwen3.5:4b` only after a running Ollama service is detected; it does not install system software silently.

## 7. Naming rules

The default template is `{date}_{title}_{identifier}`:

- `date`: capture date formatted `YYYYMMDD`.
- `title`: model title, trimmed, normalized to NFC, and limited to 40 Unicode code points.
- `identifier`: first eight hexadecimal characters of SHA-256 over file size plus the first and last 1 MiB of file content.

Filename sanitization removes control characters and `/\\:*?"<>|`, collapses whitespace and repeated separators, strips leading/trailing dots and spaces, and rejects `.` or `..`. The original extension is preserved in lowercase. If two selected items resolve to the same target, videoX appends `_02`, `_03`, and so on before the extension. Existing unrelated target files are hard conflicts and cannot be overwritten.

## 8. Apply and undo algorithm

Before applying, the server revalidates every selected source path, fingerprint, target filename, folder boundary, and target conflict. Symlinks are ignored during scan and rejected during apply. Every source and target must remain a direct child of the job folder after `realpath` normalization.

Apply uses a same-directory two-phase rename:

1. Persist a `prepared` transaction.
2. Rename every source to a unique hidden temporary name.
3. Rename every temporary file to its final target.
4. Persist progress after each filesystem operation.
5. Mark the transaction `applied` and the job `applied`.

Case-only changes and swap-like names therefore work on case-insensitive filesystems. On failure, completed operations roll back in reverse order. Undo repeats the same validation and two-phase strategy from current targets back to original names. Undo refuses to overwrite files or operate when a target fingerprint changed after apply.

## 9. Review interface

The review page shows setup state, job progress, media thumbnail/contact strip, original filename, editable proposal, confidence, selection checkbox, and conflict/error state. The apply button stays disabled until all selected proposals pass validation and the user checks a confirmation box showing the selected count.

After apply, the page shows the transaction result and an Undo button. Setup instructions distinguish:

- FFmpeg missing: show platform-specific installation command.
- Ollama missing: link to the official installer and show the local verification command.
- Model missing: enable one-click pull and display progress.

The UI uses accessible native controls, keyboard navigation, and system fonts. V1 optimizes for correctness and inspection density rather than decorative animation.

## 10. Installation and distribution

Development requires Node.js `>=22.22.0`, npm, and FFmpeg. `npm run install:hermes` builds all workspaces and invokes the installed Hermes CLI:

```bash
hermes mcp add videox --command node --args /absolute/path/to/videoX/apps/server/dist/mcp.js
```

The installer uses the official CLI rather than editing `~/.hermes/config.yaml` directly. The repository retains its own license and third-party notices. Hermes Agent's MIT license permits this integration, but Hermes/Nous/DeepSeek brand names are dependency disclosures, not product endorsement.

## 11. Verification

Automated tests cover sanitization, template rendering, collision allocation, direct-child path enforcement, fingerprint validation, transaction rollback, undo refusal after external changes, FFprobe parsing, Ollama JSON validation, MCP tool schemas, HTTP token/revision checks, and React review behavior.

The end-to-end smoke test generates disposable image/video fixtures with FFmpeg under a temporary directory, runs the local fake Ollama server, scans and analyzes them, applies edited proposals through the HTTP API, verifies final names and source absence, performs undo, and verifies byte-identical originals. No test operates on real user media.

## 12. Acceptance criteria

- Hermes discovers all five non-destructive videoX tools.
- A folder with supported images and videos reaches a reviewable `ready` state.
- Qwen3.5 4B receives an image or three representative video frames locally.
- Review edits and selections survive refresh through persisted job revision data.
- MCP calls alone cannot rename or undo any file.
- Apply requires a valid loopback token, current revision, and explicit confirmation.
- Collisions and external file changes are blocked without overwriting anything.
- A successful batch can be undone to the original names and bytes.
- The Hermes repository remains unmodified; videoX installs as an external MCP server.
