import type { Server } from "node:http";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";

import { VideoXService, type Job } from "@videox/core";

export interface HttpAppOptions {
  service: VideoXService;
  staticDir?: string;
}

function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  const normalized = host.toLowerCase();
  if (/^\[::1\](?::\d+)?$/.test(normalized)) return true;
  const hostname = normalized.split(":", 1)[0];
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.header("authorization");
  return authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined;
}

function routeParam(request: Request, name: string): string {
  const value = request.params[name];
  if (typeof value !== "string") throw new Error(`Missing route parameter: ${name}`);
  return value;
}

function publicJob(job: Job): Omit<Job, "reviewTokenHash"> {
  const { reviewTokenHash: _reviewTokenHash, ...result } = job;
  return result;
}

function statusForError(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("Stale revision")) return 409;
  if (/exists|occupied|conflict|fingerprint|Duplicate target/i.test(message)) return 409;
  if (/ENOENT|not found/i.test(message)) return 404;
  return 400;
}

export function createHttpApp({ service, staticDir }: HttpAppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    if (!isAllowedHost(request.headers.host)) {
      response.status(403).json({ error: "Host must be loopback" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  const authorizeJob = async (request: Request, response: Response, next: NextFunction) => {
    const token = bearerToken(request);
    if (!token) {
      response.status(401).json({ error: "Missing review token" });
      return;
    }
    try {
      if (!await service.verifyReviewToken(routeParam(request, "id"), token)) {
        response.status(401).json({ error: "Invalid review token" });
        return;
      }
      next();
    } catch {
      response.status(401).json({ error: "Invalid review token" });
    }
  };

  app.get("/api/setup", async (_request, response, next) => {
    try {
      response.json(await service.setupStatus());
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/setup/pull-model", async (request, response, next) => {
    const parsed = z.object({ jobId: z.string().min(1) }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "jobId is required" });
      return;
    }
    const token = bearerToken(request);
    if (!token || !await service.verifyReviewToken(parsed.data.jobId, token).catch(() => false)) {
      response.status(401).json({ error: "Invalid review token" });
      return;
    }
    try {
      const progress: unknown[] = [];
      await service.pullModel((update) => progress.push(update));
      response.json({ progress });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/jobs/:id", authorizeJob, async (request, response, next) => {
    try {
      response.json(publicJob(await service.getJob(routeParam(request, "id"))));
    } catch (error) {
      next(error);
    }
  });

  const patchSchema = z.object({
    revision: z.number().int().nonnegative(),
    items: z.array(z.object({
      id: z.string().min(1),
      selected: z.boolean(),
      proposedName: z.string().min(1).optional(),
    })),
  }).strict();
  app.patch("/api/jobs/:id", authorizeJob, async (request, response, next) => {
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid job patch", details: parsed.error.issues });
      return;
    }
    try {
      const job = await service.updateJob(routeParam(request, "id"), parsed.data.revision, parsed.data.items);
      response.json(publicJob(job));
    } catch (error) {
      next(error);
    }
  });

  const mutationSchema = z.object({
    revision: z.number().int().nonnegative(),
    confirmed: z.literal(true),
  }).passthrough();
  app.post("/api/jobs/:id/apply", authorizeJob, async (request, response, next) => {
    const parsed = mutationSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Apply requires current revision and confirmed: true" });
      return;
    }
    try {
      const result = await service.applyJob(routeParam(request, "id"), parsed.data.revision);
      response.json({
        job: publicJob(result.job),
        revision: result.job.revision,
        transactionId: result.transaction.id,
        transactionStatus: result.transaction.status,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/transactions/:id/undo", async (request, response, next) => {
    const parsed = mutationSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Undo requires current revision and confirmed: true" });
      return;
    }
    try {
      const transaction = await service.store.loadTransaction(routeParam(request, "id"));
      const token = bearerToken(request);
      if (!token || !await service.verifyReviewToken(transaction.jobId, token)) {
        response.status(401).json({ error: "Invalid review token" });
        return;
      }
      const result = await service.undoTransaction(transaction.id, parsed.data.revision);
      response.json({
        job: publicJob(result.job),
        revision: result.job.revision,
        transactionId: result.transaction.id,
        transactionStatus: result.transaction.status,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/jobs/:id/previews/:itemId/:index", async (request, response, next) => {
    const token = typeof request.query.token === "string" ? request.query.token : undefined;
    if (!token || !await service.verifyReviewToken(routeParam(request, "id"), token).catch(() => false)) {
      response.status(401).end();
      return;
    }
    try {
      const job = await service.getJob(routeParam(request, "id"));
      const item = job.items.find((candidate) => candidate.id === routeParam(request, "itemId"));
      const index = Number.parseInt(routeParam(request, "index"), 10);
      const previewPath = item?.previewPaths[index];
      if (!previewPath) {
        response.status(404).end();
        return;
      }
      response.sendFile(path.resolve(previewPath));
    } catch (error) {
      next(error);
    }
  });

  if (staticDir) {
    app.use(express.static(staticDir));
    app.get("/{*path}", (_request, response) => response.sendFile(path.join(staticDir, "index.html")));
  }

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    response.status(statusForError(error)).json({ error: error instanceof Error ? error.message : String(error) });
  });
  return app;
}

export async function startHttpServer(
  app: express.Express,
  preferredPort = 47_831,
): Promise<{ server: Server; port: number }> {
  for (let port = preferredPort; port < preferredPort + 20; port += 1) {
    try {
      const server = await new Promise<Server>((resolve, reject) => {
        const candidate = app.listen(port, "127.0.0.1", () => resolve(candidate));
        candidate.once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error("Loopback HTTP server did not expose a TCP port");
      }
      return { server, port: address.port };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("No loopback HTTP port available");
}
