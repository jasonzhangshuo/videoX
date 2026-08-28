import { createServer, type Server } from "node:http";

export interface FakeOllama {
  url: string;
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startFakeOllama(): Promise<FakeOllama> {
  const requests: Array<Record<string, unknown>> = [];
  let analysisCount = 0;
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/api/chat") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      analysisCount += 1;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        message: {
          content: JSON.stringify({
            title: analysisCount === 1 ? "测试图片" : "测试视频",
            subjects: ["生成素材"],
            scene: "一次性验收",
            confidence: 0.95,
          }),
        },
      }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake Ollama did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
