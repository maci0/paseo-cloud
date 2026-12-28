import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { createInterface } from "node:readline";
import type { Launch } from "./types";

export interface RunOptions {
  cwd: string;
  input?: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Sent when `signal` aborts. The process is killed if it is still there 5 s later. */
  abortSignal?: () => NodeJS.Signals;
  onLine?(line: string): void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const KILL_AFTER_MS = 5_000;
const MAX_OUTPUT = 4 * 1024 * 1024;

/** Run a CLI to its end. Resolves whatever its exit code; rejects when it can't be started. */
export function run(launch: Launch, args: readonly string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(launch.command, [...launch.args, ...args], {
      cwd: options.cwd,
      env: { ...launch.env, ...options.env },
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let kill: NodeJS.Timeout | undefined;
    const stop = (signal: NodeJS.Signals) => {
      void terminateProcess(child, signal);
      kill ??= setTimeout(() => void terminateProcess(child, "SIGKILL"), KILL_AFTER_MS);
    };
    const onAbort = () => stop(options.abortSignal?.() ?? "SIGTERM");
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop("SIGTERM");
        }, options.timeoutMs)
      : undefined;
    const done = () => {
      clearTimeout(timer);
      clearTimeout(kill);
      options.signal?.removeEventListener("abort", onAbort);
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
    });
    const onLine = options.onLine;
    if (onLine) {
      createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on("line", onLine);
    } else {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout = (stdout + chunk).slice(-MAX_OUTPUT);
      });
    }
    child.on("error", (error) => {
      done();
      reject(error);
    });
    child.on("close", (code) => {
      done();
      resolve({ code, stdout, stderr, timedOut });
    });
    // A CLI that exits early closes its stdin first; its exit code says why.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}

/** The line of a CLI's error output that says what went wrong, short enough for a message. */
export function errorLine(result: RunResult, fallback: string): string {
  if (result.timedOut) return `${fallback}: the command took too long.`;
  const lines = `${result.stderr}\n${result.stdout}`
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.find((candidate) => /^(?:error|fatal)\b/i.test(candidate)) ?? lines.at(-1);
  return line ? line.replace(/^error:\s*/i, "").slice(0, 400) : `${fallback} (exit code ${result.code}).`;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Arguments share one process limit on Linux: 128 KiB each. */
export const MAX_ARGUMENT_BYTES = 120_000;

export function assertArgument(prompt: string): void {
  if (Buffer.byteLength(prompt) > MAX_ARGUMENT_BYTES) {
    throw new Error("The first message is too long for this CLI (120 KB at most). Shorten it or put it in a file.");
  }
}
