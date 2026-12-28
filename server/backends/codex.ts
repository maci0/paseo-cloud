import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, text, todoItem, toolDetail, toolItem, type ToolStatus } from "../items";
import { findLimit } from "../limits";
import { dataDir } from "../paths";
import { errorLine, run } from "../process";
import { RpcClient } from "../rpc";
import { type Backend, type Launch, STOP, type TurnRequest, type TurnResult } from "../types";

export const codex: Backend = {
  family: "codex",
  id: "codex-cloud",
  label: "Codex Cloud",
  description: "Codex in OpenAI's cloud",
  icon: "assets/codex.svg",
  command: "codex",
  docsUrl: "https://developers.openai.com/codex/cloud",
  images: "always",
  switchesModel: true,
  attaches: "never",
  models,
  run: turn,
};

const NAME_TIMEOUT_MS = 20_000;

async function models(launch: Launch): Promise<ProviderModel[]> {
  const client = new RpcClient(launch, ["app-server"], process.cwd());
  try {
    await client.request("initialize", { clientInfo: { name: "paseo-cloud", version: "0.1.0" } });
    client.notify("initialized", {});
    const result = record(await client.request("model/list", {}));
    return (Array.isArray(result.data) ? result.data : []).flatMap((entry): ProviderModel[] => {
      const model = record(entry);
      const id = text(model.model) || text(model.id);
      if (!id || model.hidden === true) return [];
      const efforts = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
      const chosen = text(model.defaultReasoningEffort);
      return [
        {
          id,
          label: text(model.displayName) || id,
          description: text(model.description) || undefined,
          isDefault: model.isDefault === true,
          thinkingOptions: efforts.flatMap((effort) => {
            const level = text(record(effort).reasoningEffort);
            return level ? [{ id: level, label: capital(level), isDefault: level === chosen }] : [];
          }),
          defaultThinkingOptionId: chosen || undefined,
        },
      ];
    });
  } finally {
    await client.close();
  }
}

export function capital(word: string): string {
  return word === "xhigh" ? "Extra high" : word.charAt(0).toUpperCase() + word.slice(1);
}

/** What a turn's event stream says, read line by line. */
export class CodexEvents {
  threadId: string | null = null;
  error: string | null = null;
  completed = false;

  constructor(private readonly turn: Pick<TurnRequest, "turnKey" | "emit">) {}

  line(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line));
    } catch {
      return;
    }
    if (event.type === "thread.started") this.threadId = text(event.thread_id) || null;
    else if (event.type === "turn.completed") this.completed = true;
    else if (event.type === "turn.failed") this.error = text(record(event.error).message) || "Codex couldn't finish.";
    else if (event.type === "error") this.error = text(event.message) || this.error;
    else if (typeof event.type === "string" && event.type.startsWith("item."))
      this.item(event.type, record(event.item));
  }

  private item(event: string, item: Record<string, unknown>): void {
    // Item numbers start again with every turn.
    const id = `${this.turn.turnKey}:${text(item.id)}`;
    const running: ToolStatus = event === "item.completed" ? "completed" : "running";
    const status: ToolStatus = item.status === "failed" ? "failed" : running;
    switch (item.type) {
      case "agent_message":
        if (text(item.text)) this.turn.emit({ type: "assistant_message", id, text: text(item.text) });
        return;
      case "reasoning":
        if (text(item.text)) this.turn.emit({ type: "reasoning", id, text: text(item.text) });
        return;
      case "command_execution":
        this.turn.emit(
          toolItem(
            id,
            "shell",
            {
              type: "shell",
              command: text(item.command),
              output: text(item.aggregated_output),
              exitCode: typeof item.exit_code === "number" ? item.exit_code : null,
            },
            status,
            `Exit code ${item.exit_code}`,
          ),
        );
        return;
      case "file_change":
        for (const [index, change] of (Array.isArray(item.changes) ? item.changes : []).entries()) {
          const path = text(record(change).path);
          this.turn.emit(toolItem(`${id}:${index}`, "edit", { type: "edit", filePath: path }, status));
        }
        return;
      case "web_search":
        this.turn.emit(toolItem(id, "web_search", toolDetail("web_search", item, undefined), status));
        return;
      case "todo_list": {
        const todo = todoItem(id, item.items);
        if (todo) this.turn.emit(todo);
        return;
      }
      case "mcp_tool_call":
        this.turn.emit(
          toolItem(
            id,
            `${text(item.server)}.${text(item.tool)}`,
            toolDetail("mcp", record(item.arguments), item.result ? JSON.stringify(item.result) : undefined),
            status,
            text(record(item.error).message),
          ),
        );
        return;
      case "error":
        this.turn.emit({ type: "notification", id, level: "warning", message: text(item.message) });
        return;
    }
  }
}

async function turn(request: TurnRequest): Promise<TurnResult> {
  if (request.prompt === null) return { kind: "completed" };
  const events = new CodexEvents(request);
  const images = await writeImages(request);
  let known = request.conversation?.id ?? null;
  // Held back until the thread has an ID: before that, it would go on without anyone knowing.
  const stop = new AbortController();
  let named: () => void = () => {};
  const hasName = new Promise<void>((resolve) => {
    named = resolve;
  });
  if (known) named();
  const onAbort = () => {
    const timer = setTimeout(named, NAME_TIMEOUT_MS);
    void hasName.then(() => {
      clearTimeout(timer);
      stop.abort();
    });
  };
  request.signal.addEventListener("abort", onAbort, { once: true });
  const args = [
    "exec",
    ...(request.conversation ? ["resume"] : []),
    "--cloud",
    "--json",
    ...(request.model ? ["--model", request.model] : []),
    ...(request.effort ? ["--effort", request.effort] : []),
    ...(request.environment && !request.conversation ? ["--env", request.environment] : []),
    ...images.map((path) => `--image=${path}`),
    ...(request.conversation ? [request.conversation.id] : []),
    "-",
  ];
  try {
    const result = await run(request.launch, args, {
      cwd: request.cwd,
      input: request.prompt,
      signal: stop.signal,
      // Codex stops the cloud turn when it is interrupted, and leaves it running when it is killed.
      abortSignal: () => (request.signal.reason === STOP ? "SIGINT" : "SIGKILL"),
      onLine(line) {
        events.line(line);
        if (events.threadId && events.threadId !== known) {
          known = events.threadId;
          request.update({ ...request.conversation, id: known });
          named();
        }
      },
    });
    if (request.signal.aborted) return { kind: "canceled" };
    if (events.completed && !events.error) return { kind: "completed" };
    const message = events.error ?? errorLine(result, "Codex couldn't run the cloud turn");
    const limit = findLimit(message);
    return limit ? { kind: "limited", ...limit } : { kind: "failed", message: message.slice(0, 600) };
  } finally {
    named();
    request.signal.removeEventListener("abort", onAbort);
    await Promise.all(images.map((path) => rm(path, { force: true })));
  }
}

async function writeImages(request: TurnRequest): Promise<string[]> {
  if (request.images.length === 0) return [];
  const directory = await dataDir("images");
  return Promise.all(
    request.images.map(async (image, index) => {
      const extension = /^image\/(png|jpeg|gif|webp)$/.exec(image.mimeType)?.[1] ?? "png";
      const path = join(directory, `${request.turnKey}-${index}.${extension}`);
      await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
      return path;
    }),
  );
}
