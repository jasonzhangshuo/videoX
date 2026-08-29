# videoX ChatCut Material Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate a resumable, versioned JSON and Markdown visual material archive that ChatCut can read without rerunning visual analysis.

**Architecture:** Keep the existing three-frame naming pipeline intact. Add a separate adaptive visual timeline pipeline that extracts up to 120 ordered frames per video, analyzes batches of six with local Ollama structured outputs, atomically writes per-item artifacts, then produces a folder manifest and Markdown summary. Reuse the existing five MCP tools by adding `detailLevel: "chatcut"` to `videox_analyze_job`; do not add a sixth tool.

**Tech Stack:** TypeScript 5.9, Node.js 24, Zod, Vitest, FFmpeg/FFprobe, Ollama `/api/chat`, MCP SDK, existing `JsonStore` patterns.

**Spec:** `docs/superpowers/specs/2026-08-29-videox-chatcut-material-archive-design.md`

## Global Constraints

- Hermes MCP must expose exactly five non-destructive tools and no apply/undo tool.
- Apply and undo remain loopback review HTTP actions requiring token, current revision, and `confirmed: true`.
- Scan top-level supported media only; do not recurse or follow symlinks.
- Keep 15%, 50%, 85% frames for naming.
- Detailed video sampling targets 2-second spacing, at least 3 and at most 120 frames, with code-owned timestamps.
- Send visual requests only to local Ollama `qwen3.5:4b` with JSON Schema, `think: false`, and `temperature: 0`.
- Store artifacts below `~/.videox/archives/<jobId>` and never beside source media.
- Treat archive observations as sampled visual evidence, not audio transcription, identity, geolocation, or story conclusions.
- Use generated fixtures or copies for apply/undo tests; never rename originals in `/Users/jasonzhang/Desktop/dji-pocket3`.

---

### Task 1: Archive contracts and deterministic sampling

**Files:**
- Create: `packages/core/src/material-archive.ts`
- Create: `packages/core/src/material-archive.test.ts`
- Modify: `packages/core/src/types.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces: `computeMaterialSampleTimestamps(durationSeconds: number): number[]`
- Produces: `formatTimestamp(seconds: number): string`
- Produces: `VisualObservationSchema`, `MaterialItemArchiveSchema`, `MaterialArchiveManifestSchema`
- Produces from `types.ts`: `ArchiveProgressSchema`
- Produces: `MATERIAL_ARCHIVE_SCHEMA_ID = "videox.chatcut.material-archive.v1"`

- [x] **Step 1: Write failing sampling and schema tests**

```ts
expect(computeMaterialSampleTimestamps(0.8)).toEqual([0.4]);
expect(computeMaterialSampleTimestamps(4)).toEqual([0.5, 2, 3.5]);
const long = computeMaterialSampleTimestamps(458.837);
expect(long).toHaveLength(120);
expect(long[0]).toBe(0.5);
expect(long.at(-1)).toBe(458.337);
expect(formatTimestamp(65.432)).toBe("00:01:05.432");
expect(() => VisualObservationSchema.parse({
  sampleIndex: 0,
  timestampSeconds: 0.5,
  timestamp: "00:00:00.500",
  description: "人物坐在车内",
  subjects: [["人物"]],
})).toThrow();
```

- [x] **Step 2: Run the test and verify missing exports fail**

Run: `npx vitest run packages/core/src/material-archive.test.ts`

Expected: FAIL because `material-archive.ts` and its exports do not exist.

- [x] **Step 3: Implement contracts and sampling**

```ts
export const MATERIAL_ARCHIVE_SCHEMA_ID = "videox.chatcut.material-archive.v1" as const;

export function computeMaterialSampleTimestamps(durationSeconds: number): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("Video duration must be positive");
  if (durationSeconds <= 1) return [roundMillis(durationSeconds / 2)];
  const start = Math.min(0.5, durationSeconds / 2);
  const end = Math.max(start, durationSeconds - 0.5);
  const count = Math.min(120, Math.max(3, Math.floor(durationSeconds / 2) + 1));
  return Array.from({ length: count }, (_, index) => roundMillis(start + ((end - start) * index) / (count - 1)))
    .filter((value, index, values) => index === 0 || value !== values[index - 1]);
}
```

Define the exact `VisualObservation` fields from the spec. Define `ArchiveProgressSchema` beside `JobSchema` in `types.ts`, then extend `JobSchema` with optional `archive: ArchiveProgressSchema` so old job files continue to parse. This avoids a schema import cycle between job types and material item types.

- [x] **Step 4: Run focused tests and typecheck**

Run: `npx vitest run packages/core/src/material-archive.test.ts && npm run build -w @videox/core`

Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add packages/core/src/material-archive.ts packages/core/src/material-archive.test.ts packages/core/src/types.ts packages/core/src/index.ts
git commit -m "feat: define ChatCut archive contracts"
```

### Task 2: Detailed frame extraction and Ollama batch observations

**Files:**
- Create: `packages/core/src/material-analysis.ts`
- Create: `packages/core/src/material-analysis.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Consumes: `computeMaterialSampleTimestamps`, `VisualObservationSchema`
- Produces: `extractMaterialFrames(item: MediaItem, outputDir: string): Promise<MaterialFrame[]>`
- Produces: `analyzeMaterialFrames(frames: MaterialFrame[], options?: OllamaOptions): Promise<VisualObservation[]>`
- `MaterialFrame` is `{ sampleIndex: number; timestampSeconds: number; timestamp: string; previewPath: string }`

- [ ] **Step 1: Write failing extraction and request-contract tests**

Use a generated 4-second MP4 and assert frame names and timestamps:

```ts
const frames = await extractMaterialFrames(videoItem, outputDir);
expect(frames.map((frame) => frame.timestampSeconds)).toEqual([0.5, 2, 3.5]);
expect(frames.map((frame) => basename(frame.previewPath))).toEqual([
  "sample-0001-000000500.jpg",
  "sample-0002-000002000.jpg",
  "sample-0003-000003500.jpg",
]);
```

Capture fake Ollama request bodies and assert every request has at most six images, a JSON Schema whose `sampleIndex` is an integer, `think: false`, and `options.temperature === 0`. Return one invalid index set first and a corrected set second; assert exactly one repair request.

- [ ] **Step 2: Run the focused test and verify it fails**

Run: `npx vitest run packages/core/src/material-analysis.test.ts`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement frame extraction**

For images, transcode one JPEG preview and return timestamp zero. For video, probe duration, call `computeMaterialSampleTimestamps`, and run FFmpeg once per timestamp with the existing `scale=min(1280\,iw):-2` filter. Use zero-padded names derived only from code-owned indexes and milliseconds.

- [ ] **Step 4: Implement structured batch analysis**

```ts
for (let offset = 0; offset < frames.length; offset += 6) {
  const batch = frames.slice(offset, offset + 6);
  const content = await postBatch(batch, promptFor(batch), options);
  const parsed = BatchObservationSchema.parse(JSON.parse(extractFirstJsonObject(content)));
  assertExactIndexes(parsed.observations, batch.map((frame) => frame.sampleIndex));
  observations.push(...bindCodeOwnedTimes(parsed.observations, batch));
}
```

The prompt says images are ordered by `sampleIndex`, visible text must be copied only when legible, unknown identity/location stays unknown, and story meaning must not be inferred. Retry one invalid batch with the validation error and original response.

- [ ] **Step 5: Run focused tests and build**

Run: `npx vitest run packages/core/src/material-analysis.test.ts && npm run build -w @videox/core`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/material-analysis.ts packages/core/src/material-analysis.test.ts packages/core/src/index.ts
git commit -m "feat: analyze adaptive visual timelines"
```

### Task 3: Atomic archive storage and Markdown rendering

**Files:**
- Create: `packages/core/src/archive-store.ts`
- Create: `packages/core/src/archive-store.test.ts`
- Create: `packages/core/src/archive-markdown.ts`
- Create: `packages/core/src/archive-markdown.test.ts`
- Modify: `packages/core/src/store.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Consumes: material archive schemas from Task 1
- Produces: `MaterialArchiveStore`
- Produces: `renderMaterialArchiveMarkdown(manifest, itemArchives): string`
- `MaterialArchiveStore.saveItem`, `.loadReusableItem`, `.saveManifest`, `.saveSummary`

- [ ] **Step 1: Write failing storage tests**

Create a temporary store, save an item, reload it with matching fingerprint/model/sampling version, and assert reuse. Change one byte of fingerprint or sampling version and assert `loadReusableItem` returns `undefined`. Assert no `.tmp` remains after successful writes.

- [ ] **Step 2: Write failing Markdown escaping tests**

```ts
const markdown = renderMaterialArchiveMarkdown(manifest, [item]);
expect(markdown).toContain("视觉覆盖：密集代表性采样，不是逐帧穷举");
expect(markdown).toContain("音频分析：否");
expect(markdown).toContain("00:00:02.000");
expect(markdown).toContain("桌面\\|窗口");
expect(markdown).not.toContain("桌面|窗口");
```

- [ ] **Step 3: Run the tests and verify missing modules fail**

Run: `npx vitest run packages/core/src/archive-store.test.ts packages/core/src/archive-markdown.test.ts`

- [ ] **Step 4: Implement atomic storage**

Add `archivesDir = path.join(dataDir, "archives")` to `JsonStore.initialize`. `MaterialArchiveStore` writes UTF-8 content through an `open(..., "wx", 0o600)` temporary file, `sync()`, close, then rename. Validate JSON with its Zod schema before writing.

- [ ] **Step 5: Implement deterministic Markdown**

Render the evidence disclaimer first, then one section per item and one table row per observation. Escape backslash, pipe, CR/LF, and trim cell values. Never render base64 data.

- [ ] **Step 6: Run focused tests and build**

Run: `npx vitest run packages/core/src/archive-store.test.ts packages/core/src/archive-markdown.test.ts && npm run build -w @videox/core`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/archive-store.ts packages/core/src/archive-store.test.ts packages/core/src/archive-markdown.ts packages/core/src/archive-markdown.test.ts packages/core/src/store.ts packages/core/src/index.ts
git commit -m "feat: persist ChatCut material archives"
```

### Task 4: Resumable service orchestration

**Files:**
- Modify: `packages/core/src/service.ts`
- Modify: `packages/core/src/service.test.ts`
- Modify: `packages/core/src/types.ts`

**Interfaces:**
- Consumes: `extractMaterialFrames`, `analyzeMaterialFrames`, `MaterialArchiveStore`
- Produces: `startMaterialArchive(jobId: string): Promise<ArchiveProgress>`
- Produces: background task registry that deduplicates concurrent starts for the same job

- [ ] **Step 1: Write failing service tests**

Inject fake frame extraction and analysis dependencies. Assert `startMaterialArchive` returns queued/analyzing without waiting, `getJobStatus` exposes progress, each completed item increments persisted progress, two concurrent starts execute once, and a matching prewritten item archive skips fake analysis.

- [ ] **Step 2: Run service tests and verify failure**

Run: `npx vitest run packages/core/src/service.test.ts`

Expected: FAIL because `startMaterialArchive` and archive progress do not exist.

- [ ] **Step 3: Implement background start and per-item persistence**

```ts
async startMaterialArchive(jobId: string): Promise<ArchiveProgress> {
  const existing = this.archiveTasks.get(jobId);
  if (!existing) {
    const task = this.generateMaterialArchive(jobId).finally(() => this.archiveTasks.delete(jobId));
    this.archiveTasks.set(jobId, task);
  }
  return (await this.store.loadJob(jobId)).archive!;
}
```

Initialize exact total sample count before starting. For each item: validate the source fingerprint, reuse or generate the item artifact, update counters, and persist the job. After all items, atomically save manifest and summary, then set `ready`, `partial`, or `failed`.

- [ ] **Step 4: Add failure isolation and restart semantics**

Record a failed item in the manifest and continue. On a new start, treat stale `queued` or `analyzing` as resumable; reuse valid items and recompute final artifacts. Do not alter `selected`, `proposedName`, or transaction state.

- [ ] **Step 5: Run focused tests and build**

Run: `npx vitest run packages/core/src/service.test.ts && npm run build -w @videox/core`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/service.ts packages/core/src/service.test.ts packages/core/src/types.ts
git commit -m "feat: orchestrate resumable archive jobs"
```

### Task 5: Keep five MCP tools and expose archive paths

**Files:**
- Modify: `apps/server/src/mcp.ts`
- Modify: `apps/server/src/mcp.test.ts`
- Modify: `tests/e2e/videox.e2e.test.ts`

**Interfaces:**
- Consumes: `VideoXService.startMaterialArchive`, archive fields from `getJobStatus`
- Produces: optional `detailLevel: "naming" | "chatcut"` input on `videox_analyze_job`

- [ ] **Step 1: Write failing MCP tests**

Call `videox_analyze_job` with `detailLevel: "chatcut"` on a ready job and assert the response contains archive status. Assert the sorted tool names remain exactly:

```ts
[
  "videox_analyze_job",
  "videox_job_status",
  "videox_review_job",
  "videox_scan_folder",
  "videox_setup_status",
]
```

Assert neither tool descriptions nor names expose apply/undo.

- [ ] **Step 2: Run MCP tests and verify failure**

Run: `npx vitest run apps/server/src/mcp.test.ts`

- [ ] **Step 3: Implement the optional mode**

For `naming`, preserve the synchronous existing behavior. For `chatcut`, run the existing naming analysis first when the job is still `scanned`; if it is already `ready`, reuse it. Then call `startMaterialArchive` and return immediately with `archive`. Extend `videox_job_status` output through the service, including paths only after they exist.

- [ ] **Step 4: Extend e2e with generated media**

Use fake Ollama and generated image/MP4. Poll `videox_job_status` until archive status is terminal, parse `manifestPath`, assert schema ID, read `summaryPath`, and verify source fixture hashes and names remain unchanged.

- [ ] **Step 5: Run MCP and e2e tests**

Run: `npx vitest run apps/server/src/mcp.test.ts tests/e2e/videox.e2e.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/mcp.ts apps/server/src/mcp.test.ts tests/e2e/videox.e2e.test.ts
git commit -m "feat: expose ChatCut archives through safe MCP"
```

### Task 6: Documentation, full verification, and real-folder archive

**Files:**
- Modify: `README.md`
- Modify: `THIRD_PARTY_NOTICES.md` only if implementation introduces a new dependency
- Modify: `docs/superpowers/plans/2026-08-29-videox-chatcut-material-archive.md` checkbox states

**Interfaces:**
- Consumes: all earlier tasks
- Produces: public usage instructions and real validation evidence

- [ ] **Step 1: Update README usage and evidence boundaries**

Document the exact Hermes call:

```json
{"jobId":"<ready-job-id>","detailLevel":"chatcut"}
```

Document `manifest.json`, `summary.md`, `items/*.json`, `frames/*`, resume behavior, sampled-coverage limitation, and ChatCut's responsibility for story/audio inference.

- [ ] **Step 2: Run all automated verification**

Run:

```bash
npm test
npm run typecheck
npm run build
npm run test:e2e
```

Expected: every command exits zero.

- [ ] **Step 3: Run Hermes registration and safety smoke**

Run:

```bash
npm run install:hermes
hermes mcp test videox
```

Expected: exactly `5/5 tools enabled`; no apply/undo tool.

- [ ] **Step 4: Generate the real archive read-only**

Use the already ready job for `/Users/jasonzhang/Desktop/dji-pocket3`, start `detailLevel: "chatcut"`, poll progress to a terminal state, and validate both artifact files. Snapshot original top-level supported files before and after as `{name,size,mtimeMs}` and require exact equality.

- [ ] **Step 5: Validate ChatCut consumption without visual calls**

Run a read-only script from `/Users/jasonzhang/Developer/chatcut-lapian-dev` that parses the manifest and every referenced item JSON, verifies all `previewPath` files exist, reads the Markdown summary, and reports counts. Do not call Ollama from this consumer smoke.

- [ ] **Step 6: Commit documentation and plan state**

```bash
git add README.md docs/superpowers/plans/2026-08-29-videox-chatcut-material-archive.md
git commit -m "docs: explain ChatCut material archive workflow"
```

- [ ] **Step 7: Push the existing public feature branch**

Run: `git push origin HEAD:codex/videox-v1`

Expected: the existing public PR updates without modifying the Hermes repository.
