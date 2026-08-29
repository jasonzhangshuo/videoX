import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface InstallerDiagnostics {
  entryReady: boolean;
  hermesReady: boolean;
  ffmpegReady: boolean;
  ffprobeReady: boolean;
  ollamaReady: boolean;
}

export interface InstallHermesOptions {
  entryPath: string;
  checkOnly?: boolean;
  run?: (binary: string, args: string[], options: { stdio: "inherit"; input?: string }) => Promise<void>;
  resolveCommand?: (command: string) => Promise<string | undefined>;
  fileExists?: (filePath: string) => Promise<boolean>;
  write?: (message: string) => void;
}

async function resolveCommand(command: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("which", [command]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function run(binary: string, args: string[], options: { stdio: "inherit"; input?: string }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: options.input === undefined ? options.stdio : ["pipe", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${binary} exited with ${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}`));
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

export async function installHermes(options: InstallHermesOptions): Promise<InstallerDiagnostics> {
  const resolve = options.resolveCommand ?? resolveCommand;
  const exists = options.fileExists ?? fileExists;
  const execute = options.run ?? run;
  const write = options.write ?? console.log;
  const entryPath = path.resolve(options.entryPath);
  const [entryReady, hermesPath, ffmpegPath, ffprobePath, ollamaPath] = await Promise.all([
    exists(entryPath),
    resolve("hermes"),
    resolve("ffmpeg"),
    resolve("ffprobe"),
    resolve("ollama"),
  ]);
  const diagnostics: InstallerDiagnostics = {
    entryReady,
    hermesReady: Boolean(hermesPath),
    ffmpegReady: Boolean(ffmpegPath),
    ffprobeReady: Boolean(ffprobePath),
    ollamaReady: Boolean(ollamaPath),
  };

  write(`videoX entrypoint: ${entryReady ? entryPath : "missing (run npm run build)"}`);
  write(`Hermes CLI: ${hermesPath ?? "missing"}`);
  write(`FFmpeg: ${ffmpegPath ?? "missing (macOS: brew install ffmpeg)"}`);
  write(`FFprobe: ${ffprobePath ?? "missing (installed with FFmpeg)"}`);
  if (ollamaPath) {
    write(`Ollama CLI: ${ollamaPath}`);
    write("Verify the local service with: ollama list");
    write("Ensure the model is present with: ollama pull qwen3.5:4b");
  } else {
    write("Ollama: missing; install it explicitly from https://ollama.com/download, then run: ollama serve");
  }

  if (options.checkOnly) return diagnostics;
  if (!entryReady) throw new Error(`Built MCP entrypoint is missing: ${entryPath}`);
  if (!hermesPath) throw new Error("Hermes CLI is missing from PATH");
  if (!ffmpegPath || !ffprobePath) throw new Error("FFmpeg/FFprobe is missing; on macOS run: brew install ffmpeg");

  await execute(
    hermesPath,
    ["mcp", "add", "videox", "--command", process.execPath, "--args", entryPath],
    { stdio: "inherit", input: "y\nY\n" },
  );
  write("Hermes MCP server 'videox' registered or updated through the official CLI.");
  write("Verify with: hermes mcp test videox");
  write("In a running Hermes session, use: /reload-mcp");
  return diagnostics;
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  const entryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mcp.js");
  try {
    await installHermes({ entryPath, checkOnly: process.argv.includes("--check") });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
