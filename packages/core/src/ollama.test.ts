import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { analyzePreviews, getOllamaStatus, pullModel } from "./ollama.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("Ollama client", () => {
  it("validates multimodal JSON returned by qwen3.5:4b", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        message: { content: '{"title":"海边日落","subjects":["海面"],"scene":"傍晚","confidence":0.91}' },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    const root = await mkdtemp(join(tmpdir(), "videox-ollama-"));
    const fixtureJpeg = join(root, "fixture.jpg");
    await writeFile(fixtureJpeg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    });

    const result = await analyzePreviews([fixtureJpeg], {
      baseUrl: `http://127.0.0.1:${address.port}`,
      model: "qwen3.5:4b",
    });

    expect(result.title).toBe("海边日落");
    expect(capturedBody?.model).toBe("qwen3.5:4b");
    expect(capturedBody?.stream).toBe(false);
    expect(capturedBody?.think).toBe(false);
    expect(capturedBody?.format).toEqual(expect.objectContaining({
      type: "object",
      properties: expect.objectContaining({
        subjects: { type: "array", items: { type: "string" } },
      }),
      required: ["title", "subjects", "scene", "confidence"],
    }));
    expect(capturedBody?.options).toEqual({ temperature: 0 });
    expect(capturedBody?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ images: [Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64")] }),
    ]));
  });

  it("retries one invalid analysis response with a repair request", async () => {
    let calls = 0;
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        // Drain the request body before replying.
      }
      calls += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        message: { content: calls === 1 ? "not json" : '{"title":"修复结果","subjects":[],"scene":"室内","confidence":0.8}' },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    const root = await mkdtemp(join(tmpdir(), "videox-ollama-repair-"));
    const fixtureJpeg = join(root, "fixture.jpg");
    await writeFile(fixtureJpeg, "preview");
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    });

    const result = await analyzePreviews([fixtureJpeg], { baseUrl: `http://127.0.0.1:${address.port}` });

    expect(result.title).toBe("修复结果");
    expect(calls).toBe(2);
  });

  it("reports a running service with the requested model", async () => {
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });

    await expect(getOllamaStatus({ baseUrl: `http://127.0.0.1:${address.port}` })).resolves.toEqual({
      serviceReady: true,
      modelReady: true,
      model: "qwen3.5:4b",
    });
  });

  it("streams model-pull progress from newline-delimited JSON", async () => {
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        // Drain the request body before replying.
      }
      response.setHeader("content-type", "application/x-ndjson");
      response.end('{"status":"pulling manifest"}\n{"status":"success","completed":10,"total":10}\n');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    const progress: string[] = [];

    await pullModel((update) => progress.push(update.status), { baseUrl: `http://127.0.0.1:${address.port}` });

    expect(progress).toEqual(["pulling manifest", "success"]);
  });
});
