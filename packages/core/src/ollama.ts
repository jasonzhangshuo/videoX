import { readFile } from "node:fs/promises";

import { MediaAnalysisSchema, type MediaAnalysis } from "./types.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "qwen3.5:4b";
const MEDIA_ANALYSIS_FORMAT = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 40 },
    subjects: { type: "array", items: { type: "string" } },
    scene: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["title", "subjects", "scene", "confidence"],
  additionalProperties: false,
} as const;

export interface OllamaOptions {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

export interface OllamaStatus {
  serviceReady: boolean;
  modelReady: boolean;
  model: string;
  guidance?: string;
}

export interface PullProgress {
  status: string;
  completed?: number;
  total?: number;
}

export class AnalysisOutputError extends Error {
  override name = "AnalysisOutputError";
}

function requestOptions(options: OllamaOptions): Required<OllamaOptions> {
  return {
    baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, ""),
    model: options.model ?? DEFAULT_MODEL,
    timeoutMs: options.timeoutMs ?? 30_000,
  };
}

export async function getOllamaStatus(options: OllamaOptions = {}): Promise<OllamaStatus> {
  const resolved = requestOptions(options);
  try {
    const response = await fetch(`${resolved.baseUrl}/api/tags`, { signal: AbortSignal.timeout(resolved.timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json() as { models?: Array<{ name?: string; model?: string }> };
    const modelReady = (payload.models ?? []).some((entry) => (entry.name ?? entry.model) === resolved.model);
    return {
      serviceReady: true,
      modelReady,
      model: resolved.model,
      ...(modelReady ? {} : { guidance: `Run: ollama pull ${resolved.model}` }),
    };
  } catch {
    return {
      serviceReady: false,
      modelReady: false,
      model: resolved.model,
      guidance: "Install Ollama from https://ollama.com/download, then run: ollama serve",
    };
  }
}

function extractFirstJsonObject(input: string): string {
  const start = input.indexOf("{");
  if (start < 0) throw new AnalysisOutputError("Ollama response did not contain a JSON object");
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
  throw new AnalysisOutputError("Ollama response contained incomplete JSON");
}

function parseAnalysis(content: string): MediaAnalysis {
  try {
    return MediaAnalysisSchema.parse(JSON.parse(extractFirstJsonObject(content)));
  } catch (error) {
    if (error instanceof AnalysisOutputError) throw error;
    throw new AnalysisOutputError(`Ollama response failed schema validation: ${String(error)}`);
  }
}

async function postChat(
  images: string[],
  prompt: string,
  options: Required<OllamaOptions>,
): Promise<string> {
  const response = await fetch(`${options.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: options.model,
      stream: false,
      think: false,
      format: MEDIA_ANALYSIS_FORMAT,
      options: { temperature: 0 },
      messages: [{ role: "user", content: prompt, images }],
    }),
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) throw new Error(`Ollama chat failed with HTTP ${response.status}`);
  const payload = await response.json() as { message?: { content?: string } };
  if (typeof payload.message?.content !== "string") {
    throw new AnalysisOutputError("Ollama response did not include message.content");
  }
  return payload.message.content;
}

export async function analyzePreviews(
  previewPaths: string[],
  options: OllamaOptions = {},
): Promise<MediaAnalysis> {
  if (previewPaths.length === 0) throw new Error("At least one preview is required");
  const resolved = requestOptions(options);
  const images = await Promise.all(previewPaths.map(async (filePath) => (await readFile(filePath)).toString("base64")));
  const prompt = [
    "请分析这些本地媒体预览，只返回一个 JSON 对象，不要 Markdown。",
    '字段必须为：{"title":"简短具体标题","subjects":["主体"],"scene":"场景","confidence":0.0}。',
    "title 不超过 40 个 Unicode 字符；confidence 必须在 0 到 1 之间。",
  ].join("\n");
  const first = await postChat(images, prompt, resolved);
  try {
    return parseAnalysis(first);
  } catch (firstError) {
    const repaired = await postChat(images, `${prompt}\n上一次输出无效，请修复并严格只返回合法 JSON：\n${first}`, resolved);
    try {
      return parseAnalysis(repaired);
    } catch {
      throw firstError;
    }
  }
}

export async function pullModel(
  onProgress: (progress: PullProgress) => void = () => undefined,
  options: OllamaOptions = {},
): Promise<void> {
  const resolved = requestOptions(options);
  const response = await fetch(`${resolved.baseUrl}/api/pull`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: resolved.model, stream: true }),
  });
  if (!response.ok || !response.body) throw new Error(`Ollama pull failed with HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  while (true) {
    const { done, value } = await reader.read();
    pending += decoder.decode(value, { stream: !done });
    const lines = pending.split("\n");
    pending = done ? "" : lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) onProgress(JSON.parse(line) as PullProgress);
    }
    if (done) {
      if (pending.trim()) onProgress(JSON.parse(pending) as PullProgress);
      break;
    }
  }
}
