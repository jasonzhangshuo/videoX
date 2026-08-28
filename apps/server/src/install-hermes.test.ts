import { describe, expect, it, vi } from "vitest";

import { installHermes } from "./install-hermes.js";

describe("Hermes installer", () => {
  it("registers the built absolute entrypoint through the official Hermes CLI", async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const entryPath = "/tmp/videoX/apps/server/dist/mcp.js";

    await installHermes({
      entryPath,
      run: async (bin, args) => {
        calls.push({ bin, args });
      },
      resolveCommand: async (command) => `/usr/local/bin/${command}`,
      fileExists: async () => true,
      write: () => undefined,
    });

    expect(calls).toEqual([{
      bin: "/usr/local/bin/hermes",
      args: ["mcp", "add", "videox", "--command", process.execPath, "--args", entryPath],
    }]);
  });

  it("reports missing Ollama in check mode without changing Hermes configuration", async () => {
    const run = vi.fn(async () => undefined);
    const messages: string[] = [];

    const diagnostics = await installHermes({
      entryPath: "/tmp/videoX/apps/server/dist/mcp.js",
      checkOnly: true,
      run,
      resolveCommand: async (command) => command === "ollama" ? undefined : `/usr/local/bin/${command}`,
      fileExists: async () => true,
      write: (message) => messages.push(message),
    });

    expect(diagnostics.ollamaReady).toBe(false);
    expect(messages.join("\n")).toContain("https://ollama.com/download");
    expect(run).not.toHaveBeenCalled();
  });
});
