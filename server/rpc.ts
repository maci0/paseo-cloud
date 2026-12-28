import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { createInterface } from "node:readline";
import { record, text } from "./items";
import type { Launch } from "./types";

const REQUEST_TIMEOUT_MS = 120_000;

type Params = Record<string, unknown>;

/** JSON-RPC over a CLI's standard streams, one message to a line. */
export class RpcClient {
  onNotification: (method: string, params: Params) => void = () => {};
  onRequest: (method: string, params: Params) => Promise<unknown> = async (method) => {
    throw new Error(`${method} is not supported`);
  };
  /** Called when the CLI ends before `close`. */
  onExit: (error: Error) => void = () => {};
  private readonly child;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly exited: Promise<void>;
  private failure: Error | null = null;
  private nextId = 1;
  private stderr = "";

  constructor(
    private readonly launch: Launch,
    args: readonly string[],
    cwd: string,
  ) {
    this.child = spawnProcess(launch.command, [...launch.args, ...args], {
      cwd,
      env: { ...launch.env },
      stdio: "pipe",
    });
    this.child.stdin.on("error", () => {});
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4_000);
    });
    createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) =>
      this.receive(line),
    );
    this.exited = new Promise((resolve) => {
      this.child.on("error", (error) => {
        this.fail(error);
        resolve();
      });
      this.child.on("close", () => {
        const said = this.stderr.trim().split("\n").at(-1)?.slice(0, 400);
        this.fail(new Error(said || `${this.launch.command} stopped unexpectedly.`));
        resolve();
      });
    });
  }

  /** Waits without limit when `timeoutMs` is 0. */
  request(method: string, params: Params, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`${this.launch.command} didn't answer ${method} in time.`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Params): void {
    this.write({ method, params });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => void terminateProcess(this.child, "SIGTERM"), 500);
    const kill = setTimeout(() => void terminateProcess(this.child, "SIGKILL"), 3_000);
    await this.exited;
    clearTimeout(timer);
    clearTimeout(kill);
  }

  private write(message: Params): void {
    if (!this.failure) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.onExit(this.failure);
    for (const { reject } of this.pending.values()) reject(this.failure);
    this.pending.clear();
  }

  private receive(line: string): void {
    let message: Params;
    try {
      message = record(JSON.parse(line));
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      const params = record(message.params);
      if (message.id === undefined) {
        this.onNotification(message.method, params);
        return;
      }
      const id = message.id;
      this.onRequest(message.method, params).then(
        (result) => this.write({ id, result }),
        (error: Error) => this.write({ id, error: { code: -32601, message: error.message } }),
      );
      return;
    }
    const waiting = this.pending.get(Number(message.id));
    if (!waiting) return;
    this.pending.delete(Number(message.id));
    if (message.error === undefined) waiting.resolve(message.result);
    else {
      const error = record(message.error);
      waiting.reject(new Error(text(error.data) || text(error.message) || "The request failed."));
    }
  }
}
