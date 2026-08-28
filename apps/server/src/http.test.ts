import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";

import { VideoXService } from "@videox/core";
import { createHttpApp } from "./http.js";

const temporaryFolders: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryFolders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function readyFixture() {
  const root = await mkdtemp(join(tmpdir(), "videox-http-media-"));
  const dataDir = await mkdtemp(join(tmpdir(), "videox-http-data-"));
  temporaryFolders.push(root, dataDir);
  await writeFile(join(root, "a.jpg"), "fixture bytes");
  const service = new VideoXService({
    dataDir,
    probeMedia: async () => ({ creationTime: "2026-08-29T01:02:03.000Z" }),
    createPreviews: async (_item, cacheDir) => {
      await mkdir(cacheDir, { recursive: true });
      const preview = join(cacheDir, "preview.jpg");
      await writeFile(preview, "preview");
      return [preview];
    },
    analyzePreviews: async () => ({ title: "测试", subjects: [], scene: "室内", confidence: 0.9 }),
    computeIdentifier: async () => "a1b2c3d4",
    getOllamaStatus: async () => ({ serviceReady: true, modelReady: true, model: "qwen3.5:4b" }),
  });
  const scanned = await service.scanFolder(root);
  const job = await service.analyzeJob(scanned.id);
  return { root, service, token: scanned.reviewToken, job, app: createHttpApp({ service }) };
}

describe("loopback HTTP mutation boundary", () => {
  it("requires a token, current revision, and explicit confirmation", async () => {
    const { app, job, token } = await readyFixture();
    const route = `/api/jobs/${job.id}/apply`;

    await request(app).post(route).set("Host", "127.0.0.1").send({ confirmed: true, revision: job.revision }).expect(401);
    await request(app)
      .post(route)
      .set("Host", "127.0.0.1")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirmed: true, revision: job.revision - 1 })
      .expect(409);
    await request(app)
      .post(route)
      .set("Host", "127.0.0.1")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirmed: false, revision: job.revision })
      .expect(400);
  });

  it("applies a validated rename exactly through the HTTP action", async () => {
    const { app, root, job, token } = await readyFixture();

    const response = await request(app)
      .post(`/api/jobs/${job.id}/apply`)
      .set("Host", "localhost")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirmed: true, revision: job.revision })
      .expect(200);

    expect(response.body.transactionId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await readFile(join(root, "20260829_测试_a1b2c3d4.jpg"), "utf8")).toBe("fixture bytes");
  });
});
