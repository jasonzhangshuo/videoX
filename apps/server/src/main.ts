import path from "node:path";
import { fileURLToPath } from "node:url";

import { VideoXService } from "@videox/core";
import { createHttpApp, startHttpServer } from "./http.js";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const service = new VideoXService();
const app = createHttpApp({ service, staticDir: path.resolve(currentDirectory, "../public") });
const preferredPort = Number.parseInt(process.env.VIDEOX_PORT ?? "47831", 10);
const { port } = await startHttpServer(app, preferredPort);
console.error(`videoX review server listening on http://127.0.0.1:${port}`);
