import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import { contentText, pick, record, text, todoItem, toolDetail, toolItem, type ToolStatus } from "../items";
import { findLimit } from "../limits";
import { assertArgument, errorLine, MAX_ARGUMENT_BYTES, run } from "../process";
import { RpcClient } from "../rpc";
import { type Backend, type Conversation, type Launch, STOP, type TurnRequest, type TurnResult } from "../types";

export const grok: Backend = {
  family: "grok",
  id: "grok-cloud",
  label: "Grok Build Cloud",
  description: "Grok Build cloud agents",
  icon: "assets/grok.svg",
  command: "grok",
  docsUrl: "https://docs.grok.com/build",
  images: "follow-up",
  switchesModel: true,
  attaches: "again",
  maxPromptBytes: MAX_ARGUMENT_BYTES,
  models,
  run: turn,
};

const INITIALIZE = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } };
const CANCEL_GRACE_MS = 15_000;
const START_GRACE_MS = 60_000;

async function models(launch: Launch): Promise<ProviderModel[]> {
  const client = new RpcClient(launch, ["agent", "stdio"], process.cwd());
  try {
    const state = record(record(record(await client.request("initialize", INITIALIZE))._meta).modelState);
    return (Array.isArray(state.availableModels) ? state.availableModels : []).flatMap((entry): ProviderModel[] => {
      const model = record(entry);
      const id = text(model.modelId);
      if (!id) return [];
      const size = record(model._meta).totalContextTokens;
      return [
        {
          id,
          label: text(model.name) || id,
          description: text(model.description) || undefined,
          isDefault: id === "default",
          ...(typeof size === "number" ? { contextWindowMaxTokens: size } : {}),
        },
      ];
    });
  } finally {
    await client.close();
  }
}

async function turn(request: TurnRequest): Promise<TurnResult> {
  let conversation = request.conversation;
  let prompt = request.prompt;
  if (!conversation) {
    if (prompt === null) return { kind: "completed" };
    const created = await create(request, prompt);
    if ("kind" in created) return created;
    conversation = created;
    request.update(conversation);
    // It is running already. From here it is followed like any other turn.
    prompt = null;
  }
  const result = await watch(request, conversation, prompt);
  if (result.kind === "completed") await readBranch(request, conversation);
  return result;
}

async function create(request: TurnRequest, prompt: string): Promise<Conversation | TurnResult> {
  assertArgument(prompt);
  const args = [
    "cloud",
    "send",
    "--format=json",
    `--message=${prompt}`,
    ...(request.model && request.model !== "default" ? ["--model", request.model] : []),
  ];
  const before: string[] = [];
  const after: string[] = [];
  // Never cut short: an agent whose ID was not read would go on without anyone knowing.
  const attempt = () => run(request.launch, [...before, ...args, ...after], { cwd: request.cwd, timeoutMs: 180_000 });
  let result = await attempt();
  if (result.code !== 0 && /isn't trusted/.test(result.stderr)) {
    const allowed = await request.ask({
      title: "Trust this folder for Grok?",
      description: `Grok runs the hooks and settings it finds in a folder it trusts. This account doesn't trust ${request.cwd} yet.`,
      allow: "Trust and start",
      deny: "Don't start",
    });
    if (request.signal.aborted) return { kind: "canceled" };
    if (!allowed) return { kind: "failed", message: "No cloud agent was started, because the folder isn't trusted." };
    before.push("--trust");
    result = await attempt();
  }
  if (result.code !== 0 && /--push\b/.test(result.stderr)) {
    const allowed = await request.ask({
      title: "Push this branch?",
      description: "A Grok cloud agent starts from the branch on the remote, and this one isn't there yet.",
      allow: "Push and start",
      deny: "Don't start",
    });
    if (request.signal.aborted) return { kind: "canceled" };
    if (!allowed) return { kind: "failed", message: "No cloud agent was started, because the branch isn't pushed." };
    after.push("--push");
    result = await attempt();
  }
  try {
    const id = text(record(JSON.parse(result.stdout)).bcId);
    if (id) return { id, url: `https://cursor.com/agents/${id}` };
  } catch {
    // Not JSON: stderr says what went wrong.
  }
  const message = errorLine(result, "Grok couldn't start a cloud agent");
  const limit = findLimit(message, { loose: true });
  return limit ? { kind: "limited", ...limit } : { kind: "failed", message };
}

/**
 * Follow a conversation over the CLI's agent protocol. Loading it replays its history. Rows are named
 * by their place in the conversation, so a turn that is read twice updates its rows, never repeats them.
 */
export class GrokEvents {
  /** How many messages the user has sent. */
  private messages = 0;
  private block = 0;
  private open: { type: "assistant_message" | "reasoning"; id: string; text: string } | null = null;
  private readonly tools = new Map<string, Record<string, unknown>>();
  private replay: Array<() => void> = [];
  loading = true;
  /** Something came after the last message. */
  replied = false;

  constructor(
    private readonly conversation: string,
    private readonly emit: TurnRequest["emit"],
  ) {}

  /** Replay is over. Only the turn that is still wanted is shown. */
  loaded(showLast: boolean): void {
    this.loading = false;
    if (showLast) for (const show of this.replay) show();
    this.replay = [];
  }

  prompted(): void {
    this.messages += 1;
    this.block = 0;
    this.open = null;
    this.replied = false;
  }

  update(update: Record<string, unknown>): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (!this.loading) return;
        this.prompted();
        this.replay = [];
        return;
      case "agent_message_chunk":
        this.append("assistant_message", text(record(update.content).text));
        return;
      case "agent_thought_chunk":
        this.append("reasoning", text(record(update.content).text));
        return;
      case "tool_call":
      case "tool_call_update":
        this.tool(update);
        return;
      case "plan": {
        const todo = todoItem(`${this.conversation}:${this.messages}:plan`, update.entries);
        if (todo) this.show(todo);
        return;
      }
    }
  }

  private show(item: Parameters<TurnRequest["emit"]>[0]): void {
    this.replied = true;
    if (this.loading) this.replay.push(() => this.emit(item));
    else this.emit(item);
  }

  private append(type: "assistant_message" | "reasoning", chunk: string): void {
    if (!chunk) return;
    if (this.open?.type !== type) {
      this.open = { type, id: `${this.conversation}:${this.messages}:${this.block}`, text: "" };
      this.block += 1;
    }
    this.open.text += chunk;
    this.show({ ...this.open });
  }

  private tool(update: Record<string, unknown>): void {
    this.open = null;
    const id = text(update.toolCallId).replace(/\s+/g, "_");
    if (!id) return;
    const call = { ...this.tools.get(id) };
    for (const [key, value] of Object.entries(update)) if (value !== undefined && value !== null) call[key] = value;
    this.tools.set(id, call);
    const input = record(call.rawInput);
    const result = record(call.rawOutput);
    const label = text(record(record(call._meta)["x.ai/tool"]).name) || text(call.title) || "tool";
    if (label === "todo_write") {
      const todo = todoItem(`${this.conversation}:${this.messages}:todo`, input.todos);
      if (todo) this.show(todo);
      return;
    }
    const status: ToolStatus = call.status === "completed" || call.status === "failed" ? call.status : "running";
    // Until a tool has output, its content repeats its description.
    const output =
      status === "running"
        ? pick(result, "output_for_prompt")
        : pick(result, "output_for_prompt") || contentText(call.content);
    const detail = toolDetail(label, input, output || undefined);
    if (detail.type === "shell" && typeof result.exit_code === "number" && status !== "running") {
      detail.exitCode = result.exit_code;
    }
    this.show(toolItem(id, label, detail, status, output));
  }
}

async function watch(request: TurnRequest, conversation: Conversation, prompt: string | null): Promise<TurnResult> {
  if (request.signal.aborted && request.signal.reason !== STOP) return { kind: "canceled" };
  const client = new RpcClient(request.launch, ["agent", "stdio"], request.cwd);
  const events = new GrokEvents(conversation.id, request.emit);
  let running = false;
  let idle: NodeJS.Timeout | undefined;
  let finish: (result: TurnResult) => void = () => {};
  const finished = new Promise<TurnResult>((resolve) => {
    finish = resolve;
  });
  client.onNotification = (method, params) => {
    const update = record(params.update);
    if (method === "session/update") events.update(update);
    else if (method === "_x.ai/queue/changed") running ||= Boolean(params.runningPromptId);
    else if (method === "_x.ai/session_notification" && update.sessionUpdate === "turn_completed" && prompt === null) {
      if (!events.loading) finish(outcome(text(update.stop_reason)));
    }
  };
  client.onRequest = async (method, params) => {
    if (method !== "session/request_permission") throw new Error(`${method} is not supported`);
    const options = Array.isArray(params.options) ? params.options.map(record) : [];
    const allowed = await request.ask({
      title: text(record(params.toolCall).title) || "Grok asks for permission",
      allow: "Allow once",
      deny: "Deny",
    });
    const option = options.find((candidate) => candidate.kind === (allowed ? "allow_once" : "reject_once"));
    return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
  };
  const cancel = () => {
    client.notify("session/cancel", { sessionId: conversation.id });
    setTimeout(
      () => finish({ kind: "canceled", notice: `Grok didn't confirm that it stopped. Check ${conversation.url}.` }),
      CANCEL_GRACE_MS,
    ).unref();
  };
  const onAbort = () => {
    if (request.signal.reason !== STOP) return finish({ kind: "canceled" });
    if (prompt !== null || running) return cancel();
    // A followed turn may be over already. The CLI needs a moment to say so.
    setTimeout(() => (running || !events.replied ? cancel() : finish({ kind: "completed" })), 1_000).unref();
  };
  const onDetach = () => {
    if (request.signal.reason !== STOP) void client.close();
  };
  request.signal.addEventListener("abort", onDetach, { once: true });
  try {
    await client.request("initialize", INITIALIZE);
    const loaded = record(
      await client.request("session/load", { sessionId: conversation.id, cwd: request.cwd, mcpServers: [] }),
    );
    events.loaded(prompt === null);
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (request.signal.aborted) onAbort();
    if (prompt === null) {
      // The CLI names the running turn right after the load. Without one the turn is over, unless the
      // machine is still starting and nothing has been said yet.
      const loadedAt = Date.now();
      idle = setInterval(() => {
        if (!running && (events.replied || Date.now() - loadedAt > START_GRACE_MS)) finish({ kind: "completed" });
      }, 3_000);
    } else {
      if (request.model && request.model !== text(record(loaded.models).currentModelId)) {
        await client.request("session/set_model", { sessionId: conversation.id, modelId: request.model });
      }
      events.prompted();
      client
        .request(
          "session/prompt",
          {
            sessionId: conversation.id,
            prompt: [
              { type: "text", text: prompt },
              ...request.images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })),
            ],
          },
          0,
        )
        .then(
          (result) => finish(outcome(text(record(result).stopReason))),
          (error: Error) => finish(failure(error)),
        );
    }
    client.onExit = (error) => finish(failure(error));
    return await finished;
  } catch (error) {
    if (request.signal.aborted) return { kind: "canceled" };
    return failure(error instanceof Error ? error : new Error(String(error)));
  } finally {
    clearInterval(idle);
    request.signal.removeEventListener("abort", onAbort);
    request.signal.removeEventListener("abort", onDetach);
    await client.close();
  }
}

function outcome(reason: string): TurnResult {
  if (reason === "cancelled") return { kind: "canceled" };
  if (reason === "refusal") return { kind: "failed", message: "Grok declined this request." };
  return { kind: "completed" };
}

function failure(error: Error): TurnResult {
  const limit = findLimit(error.message, { loose: true });
  return limit ? { kind: "limited", ...limit } : { kind: "failed", message: error.message.slice(0, 600) };
}

async function readBranch(request: TurnRequest, conversation: Conversation): Promise<void> {
  const result = await run(request.launch, ["cloud", "get", conversation.id, "--format=json"], {
    cwd: request.cwd,
    timeoutMs: 20_000,
  });
  try {
    const branch = text(record(JSON.parse(result.stdout)).branchName);
    if (branch && branch !== conversation.branch) request.update({ ...conversation, branch });
  } catch {
    // The branch is only a help for a later move.
  }
}
