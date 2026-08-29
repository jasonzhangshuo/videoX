import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { scanFolder } from "./scanner.js";
import { analyzeMaterialFrames, extractMaterialFrames, type MaterialFrame } from "./material-analysis.js";

const execFileAsync = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function rawObservation(sampleIndex: number) {
  return {
    sampleIndex,
    description: `样本 ${sampleIndex} 的可见画面`,
    subjects: ["人物"],
    actions: ["坐着"],
    setting: "室内",
    visibleText: [],
    framing: "medium",
    qualityNotes: ["主体清晰"],
    uncertainties: [],
    confidence: 0.9,
  };
}

describe("ChatCut material visual analysis", () => {
  it("extracts deterministic time-coded frames from a four-second video", async () => {
    const root = await mkdtemp(join(tmpdir(), "videox-material-frames-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const videoPath = join(root, "clip.mp4");
    await execFileAsync("ffmpeg", [
      "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:d=4", "-pix_fmt", "yuv420p", videoPath,
    ]);
    const [item] = await scanFolder(root);

    const frames = await extractMaterialFrames(item!, join(root, "frames"));

    expect(frames.map((frame) => frame.timestampSeconds)).toEqual([0.5, 2, 3.5]);
    expect(frames.map((frame) => basename(frame.previewPath))).toEqual([
      "sample-0001-000000500.jpg",
      "sample-0002-000002000.jpg",
      "sample-0003-000003500.jpg",
    ]);
    for (const frame of frames) expect((await readFile(frame.previewPath)).byteLength).toBeGreaterThan(0);
  });

  it("batches at six images, repairs invalid indexes once, and binds code-owned timestamps", async () => {
    const requests: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      callCount += 1;
      const indexes = callCount === 1 ? [0, 1, 2, 3, 4] : callCount === 2 ? [0, 1, 2, 3, 4, 5] : [6];
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ message: { content: JSON.stringify({ observations: indexes.map(rawObservation) }) } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    const root = await mkdtemp(join(tmpdir(), "videox-material-analysis-"));
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    });
    const frames: MaterialFrame[] = [];
    for (let index = 0; index < 7; index += 1) {
      const previewPath = join(root, `frame-${index}.jpg`);
      await writeFile(previewPath, Buffer.from([0xff, 0xd8, index, 0xff, 0xd9]));
      frames.push({
        sampleIndex: index,
        timestampSeconds: index * 2 + 0.5,
        timestamp: `00:00:${(index * 2).toString().padStart(2, "0")}.500`,
        previewPath,
      });
    }

    const observations = await analyzeMaterialFrames(frames, {
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: "qwen3.5:4b",
    });

    expect(callCount).toBe(3);
    expect(observations).toHaveLength(7);
    expect(observations.map((observation) => observation.sampleIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(observations[4]).toEqual(expect.objectContaining({
      timestampSeconds: 8.5,
      timestamp: "00:00:08.500",
      previewPath: frames[4]!.previewPath,
    }));
    const imageCounts = requests.map((body) => {
      const messages = body.messages as Array<{ images?: string[] }>;
      return messages[0]?.images?.length ?? 0;
    });
    expect(imageCounts).toEqual([6, 6, 1]);
    for (const body of requests) {
      expect(body.think).toBe(false);
      expect(body.options).toEqual({ temperature: 0 });
      expect(body.format).toEqual(expect.objectContaining({ type: "object" }));
    }
  });

  it("retries one transient local request timeout", async () => {
    let calls = 0;
    const server = createServer(async (_request, response) => {
      calls += 1;
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 40));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ message: { content: JSON.stringify({ observations: [rawObservation(0)] }) } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    const root = await mkdtemp(join(tmpdir(), "videox-material-timeout-"));
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    });
    const previewPath = join(root, "frame.jpg");
    await writeFile(previewPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const result = await analyzeMaterialFrames([{
      sampleIndex: 0,
      timestampSeconds: 0.5,
      timestamp: "00:00:00.500",
      previewPath,
    }], {
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 10,
    });

    expect(calls).toBe(2);
    expect(result).toHaveLength(1);
  });
});
