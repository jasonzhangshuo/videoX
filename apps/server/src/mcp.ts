import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import { VideoXService } from "@videox/core";
import { createHttpApp, startHttpServer } from "./http.js";

export interface McpServerOptions {
  reviewBaseUrl: string;
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

async function safeTool(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonResult(await operation());
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }],
    };
  }
}

export function createMcpServer(service: VideoXService, options: McpServerOptions): McpServer {
  const server = new McpServer(
    { name: "videox", version: "0.1.0" },
    {
      instructions: "videoX scans and analyzes local media without changing it. Renaming and undo are available only in the token-protected local review page; no MCP tool can mutate files.",
    },
  );

  server.registerTool(
    "videox_analyze_job",
    {
      title: "Analyze videoX job",
      description: "Create local previews and filename proposals, or start a resumable ChatCut visual material archive. Does not rename files.",
      inputSchema: z.object({
        jobId: z.string().min(1),
        detailLevel: z.enum(["naming", "chatcut"]).optional().default("naming"),
      }),
    },
    async ({ jobId, detailLevel }) => safeTool(async () => {
      let job = await service.getJob(jobId);
      if (detailLevel === "naming" || job.status === "scanned") {
        job = await service.analyzeJob(jobId);
      }
      const archive = detailLevel === "chatcut" ? await service.startMaterialArchive(jobId) : undefined;
      return {
        jobId: job.id,
        status: job.status,
        revision: job.revision,
        proposalCount: job.items.filter((item) => item.proposedName).length,
        errorCount: job.items.filter((item) => item.error).length,
        ...(archive === undefined ? {} : { archive }),
      };
    }),
  );

  server.registerTool(
    "videox_job_status",
    {
      title: "Get videoX job status",
      description: "Return progress and error counts without returning media contents.",
      inputSchema: z.object({ jobId: z.string().min(1) }),
    },
    async ({ jobId }) => safeTool(() => service.getJobStatus(jobId)),
  );

  server.registerTool(
    "videox_review_job",
    {
      title: "Open videoX review",
      description: "Return the tokenized loopback review URL and proposal summary. Applying changes still requires an explicit browser confirmation.",
      inputSchema: z.object({ jobId: z.string().min(1) }),
    },
    async ({ jobId }) => safeTool(async () => {
      const { token, job } = await service.getReviewToken(jobId);
      const reviewUrl = new URL(options.reviewBaseUrl);
      reviewUrl.searchParams.set("job", job.id);
      reviewUrl.searchParams.set("token", token);
      return {
        jobId: job.id,
        status: job.status,
        revision: job.revision,
        proposalCount: job.items.filter((item) => item.proposedName).length,
        selectedCount: job.items.filter((item) => item.selected).length,
        reviewUrl: reviewUrl.toString(),
      };
    }),
  );

  server.registerTool(
    "videox_scan_folder",
    {
      title: "Scan folder with videoX",
      description: "Read supported top-level image and video metadata only. Does not recurse, follow symlinks, or rename files.",
      inputSchema: z.object({ folderPath: z.string().min(1) }),
    },
    async ({ folderPath }) => safeTool(async () => {
      const job = await service.scanFolder(folderPath);
      return { jobId: job.id, status: job.status, revision: job.revision, itemCount: job.items.length };
    }),
  );

  server.registerTool(
    "videox_setup_status",
    {
      title: "Check videoX setup",
      description: "Report FFmpeg, Ollama service, and qwen3.5:4b readiness with local setup guidance.",
      inputSchema: z.object({}),
    },
    async () => safeTool(() => service.setupStatus()),
  );

  return server;
}

async function runStdioServer(): Promise<void> {
  const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
  const service = new VideoXService();
  const app = createHttpApp({ service, staticDir: path.resolve(currentDirectory, "../public") });
  const preferredPort = Number.parseInt(process.env.VIDEOX_PORT ?? "47831", 10);
  const { server: httpServer, port } = await startHttpServer(app, preferredPort);
  const handle = serveStdio(() => createMcpServer(service, { reviewBaseUrl: `http://127.0.0.1:${port}/` }));
  console.error(`videoX MCP ready; review server bound to 127.0.0.1:${port}`);
  process.stdin.once("end", () => {
    void handle.close().finally(() => httpServer.close());
  });
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  await runStdioServer();
}
