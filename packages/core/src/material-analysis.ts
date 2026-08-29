import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import {
  MATERIAL_SAMPLING,
  VisualFramingSchema,
  VisualObservationSchema,
  computeMaterialSampleTimestamps,
  formatTimestamp,
  type VisualObservation,
} from "./material-archive.js";
import type { OllamaOptions } from "./ollama.js";
import { probeMedia } from "./ffmpeg.js";
import type { MediaItem } from "./types.js";

const execFileAsync = promisify(execFile);
const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "qwen3.5:4b";
const DEFAULT_TIMEOUT_MS = 300_000;

export interface MaterialFrame {
  sampleIndex: number;
  timestampSeconds: number;
  timestamp: string;
  previewPath: string;
}

const RawObservationSchema = z.object({
  sampleIndex: z.number().int().nonnegative(),
  description: z.string().min(1),
  subjects: z.array(z.string()),
  actions: z.array(z.string()),
  setting: z.string(),
  visibleText: z.array(z.string()),
  framing: VisualFramingSchema,
  qualityNotes: z.array(z.string()),
  uncertainties: z.array(z.string()),
  confidence: z.number().min(0).max(1),
});
type RawObservation = z.infer<typeof RawObservationSchema>;

const BatchObservationSchema = z.object({
  observations: z.array(RawObservationSchema),
});

function frameName(sampleIndex: number, timestampSeconds: number): string {
  const ordinal = (sampleIndex + 1).toString().padStart(4, "0");
  const milliseconds = Math.round(timestampSeconds * 1_000).toString().padStart(9, "0");
  return `sample-${ordinal}-${milliseconds}.jpg`;
}

async function extractFrame(sourcePath: string, outputPath: string, timestampSeconds?: number): Promise<void> {
  const inputArgs = timestampSeconds === undefined
    ? ["-i", sourcePath]
    : ["-ss", timestampSeconds.toFixed(3), "-i", sourcePath];
  await execFileAsync("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    ...inputArgs,
    "-frames:v",
    "1",
    "-vf",
    "scale=min(1280\\,iw):-2",
    outputPath,
  ]);
}

export async function extractMaterialFrames(item: MediaItem, outputDir: string): Promise<MaterialFrame[]> {
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  if (item.kind === "image") {
    const previewPath = path.join(outputDir, frameName(0, 0));
    await extractFrame(item.sourcePath, previewPath);
    return [{ sampleIndex: 0, timestampSeconds: 0, timestamp: formatTimestamp(0), previewPath }];
  }

  const metadata = await probeMedia(item.sourcePath);
  if (!metadata.durationSeconds || metadata.durationSeconds <= 0) {
    throw new Error(`Video duration is unavailable: ${item.originalName}`);
  }
  const timestamps = computeMaterialSampleTimestamps(metadata.durationSeconds);
  const frames: MaterialFrame[] = [];
  for (const [sampleIndex, timestampSeconds] of timestamps.entries()) {
    const previewPath = path.join(outputDir, frameName(sampleIndex, timestampSeconds));
    await extractFrame(item.sourcePath, previewPath, timestampSeconds);
    frames.push({ sampleIndex, timestampSeconds, timestamp: formatTimestamp(timestampSeconds), previewPath });
  }
  return frames;
}

function extractFirstJsonObject(input: string): string {
  const start = input.indexOf("{");
  if (start < 0) throw new Error("Ollama response did not contain a JSON object");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < input.length; index += 1) {
    const character = input[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return input.slice(start, index + 1);
    }
  }
  throw new Error("Ollama response contained incomplete JSON");
}

function responseFormat(expectedIndexes: number[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      observations: {
        type: "array",
        minItems: expectedIndexes.length,
        maxItems: expectedIndexes.length,
        items: {
          type: "object",
          properties: {
            sampleIndex: { type: "integer", enum: expectedIndexes },
            description: { type: "string", minLength: 1 },
            subjects: { type: "array", items: { type: "string" } },
            actions: { type: "array", items: { type: "string" } },
            setting: { type: "string" },
            visibleText: { type: "array", items: { type: "string" } },
            framing: { type: "string", enum: VisualFramingSchema.options },
            qualityNotes: { type: "array", items: { type: "string" } },
            uncertainties: { type: "array", items: { type: "string" } },
            confidence: { type: "number", minimum: 0, maximum: 1 },
          },
          required: [
            "sampleIndex",
            "description",
            "subjects",
            "actions",
            "setting",
            "visibleText",
            "framing",
            "qualityNotes",
            "uncertainties",
            "confidence",
          ],
          additionalProperties: false,
        },
      },
    },
    required: ["observations"],
    additionalProperties: false,
  };
}

function promptFor(frames: MaterialFrame[]): string {
  const indexGuide = frames.map((frame) => `${frame.sampleIndex}=${frame.timestamp}`).join(", ");
  return [
    "你正在为视频剪辑素材库记录按时间排序的画面观察。只返回符合 JSON Schema 的对象。",
    `图片顺序和 sampleIndex/时间为：${indexGuide}。每张图片必须恰好返回一个 observation，不得遗漏、重复或修改 sampleIndex。`,
    "只写画面可见事实，不推断人物身份、精确地点、故事意义或画外声音。无法确认的内容放入 uncertainties。",
    "visibleText 只抄录清晰可读文字；看不清则返回空数组。subjects 和 actions 必须是一维字符串数组。",
  ].join("\n");
}

function parseBatch(content: string, expectedIndexes: number[]): RawObservation[] {
  const parsed = BatchObservationSchema.parse(JSON.parse(extractFirstJsonObject(content)));
  const actualIndexes = parsed.observations.map((observation) => observation.sampleIndex).sort((left, right) => left - right);
  const sortedExpected = [...expectedIndexes].sort((left, right) => left - right);
  if (actualIndexes.length !== sortedExpected.length || actualIndexes.some((value, index) => value !== sortedExpected[index])) {
    throw new Error(`Ollama observations did not match expected sample indexes: expected ${sortedExpected.join(",")}, received ${actualIndexes.join(",")}`);
  }
  return parsed.observations;
}

async function postBatch(
  frames: MaterialFrame[],
  prompt: string,
  options: Required<OllamaOptions>,
): Promise<string> {
  const images = await Promise.all(frames.map(async (frame) => (await readFile(frame.previewPath)).toString("base64")));
  const expectedIndexes = frames.map((frame) => frame.sampleIndex);
  const response = await fetch(`${options.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: options.model,
      stream: false,
      think: false,
      format: responseFormat(expectedIndexes),
      options: { temperature: 0 },
      messages: [{ role: "user", content: prompt, images }],
    }),
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) throw new Error(`Ollama material analysis failed with HTTP ${response.status}`);
  const payload = await response.json() as { message?: { content?: string } };
  if (typeof payload.message?.content !== "string") throw new Error("Ollama response did not include message.content");
  return payload.message.content;
}

async function postBatchWithRetry(
  frames: MaterialFrame[],
  prompt: string,
  options: Required<OllamaOptions>,
): Promise<string> {
  try {
    return await postBatch(frames, prompt, options);
  } catch (firstError) {
    try {
      return await postBatch(frames, `${prompt}\n上一次本地请求失败，请按同一契约重新生成。`, options);
    } catch {
      throw firstError;
    }
  }
}

function bindFrames(observations: RawObservation[], frames: MaterialFrame[]): VisualObservation[] {
  const byIndex = new Map(observations.map((observation) => [observation.sampleIndex, observation]));
  return frames.map((frame) => VisualObservationSchema.parse({
    ...byIndex.get(frame.sampleIndex),
    ...frame,
  }));
}

export async function analyzeMaterialFrames(
  frames: MaterialFrame[],
  options: OllamaOptions = {},
): Promise<VisualObservation[]> {
  if (frames.length === 0) throw new Error("At least one material frame is required");
  const resolved: Required<OllamaOptions> = {
    baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, ""),
    model: options.model ?? DEFAULT_MODEL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  const results: VisualObservation[] = [];
  for (let offset = 0; offset < frames.length; offset += MATERIAL_SAMPLING.batchSize) {
    const batch = frames.slice(offset, offset + MATERIAL_SAMPLING.batchSize);
    const prompt = promptFor(batch);
    const first = await postBatchWithRetry(batch, prompt, resolved);
    try {
      results.push(...bindFrames(parseBatch(first, batch.map((frame) => frame.sampleIndex)), batch));
    } catch (firstError) {
      const repairPrompt = [
        prompt,
        `上一次输出无效：${firstError instanceof Error ? firstError.message : String(firstError)}`,
        "请修复并严格只返回合法 JSON：",
        first,
      ].join("\n");
      const repaired = await postBatchWithRetry(batch, repairPrompt, resolved);
      try {
        results.push(...bindFrames(parseBatch(repaired, batch.map((frame) => frame.sampleIndex)), batch));
      } catch {
        throw firstError;
      }
    }
  }
  return results;
}
