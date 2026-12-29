import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { contentText, pick, record, text, todoItem, toolDetail, toolItem } from "../items";
import { findLimit } from "../limits";
import { dataDir } from "../paths";
import { assertArgument, errorLine, MAX_ARGUMENT_BYTES, run, sleep } from "../process";
import { findDialog, openTerminal } from "../terminal";
import { type Backend, type Conversation, type Launch, STOP, type TurnRequest, type TurnResult } from "../types";
import { capital } from "./codex";

export const claude: Backend = {
  family: "claude",
  id: "claude-cloud",
  label: "Claude Code Cloud",
  description: "Claude Code sessions in Anthropic's cloud",
  icon: "assets/claude.svg",
  command: "claude",
  docsUrl: "https://code.claude.com/docs/en/claude-code-on-the-web",
  images: "never",
  switchesModel: false,
  attaches: "rest",
  maxPromptBytes: MAX_ARGUMENT_BYTES,
  models,
  run: turn,
};

/** Keeps a helper run of the CLI from loading the user's plugins, hooks and MCP servers. */
const BARE = ["--setting-sources=", "--strict-mcp-config"];
const CREATE_TIMEOUT_MS = 180_000;
const FIRST_POLL_MS = 2_000;
const LONGEST_POLL_MS = 15_000;
const MAX_FAILED_POLLS = 6;

async function models(launch: Launch): Promise<ProviderModel[]> {
  const found: ProviderModel[] = [];
  await run(launch, ["-p", "--input-format=stream-json", "--output-format=stream-json", "--verbose", ...BARE], {
    cwd: await dataDir("claude", "none"),
    input: `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
    timeoutMs: 30_000,
    onLine(line) {
      if (!line.includes('"control_response"')) return;
      const response = record(record(record(JSON.parse(line)).response).response);
      for (const entry of Array.isArray(response.models) ? response.models : []) {
        const model = record(entry);
        const id = text(model.value);
        if (!id) continue;
        const efforts = Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels.map(text) : [];
        found.push({
          id,
          label: text(model.displayName) || id,
          description: text(model.description) || undefined,
          isDefault: id === "default",
          thinkingOptions: efforts.filter(Boolean).map((level) => ({ id: level, label: capital(level) })),
        });
      }
    },
  });
  return found;
}

async function turn(request: TurnRequest): Promise<TurnResult> {
  let conversation = request.conversation;
  if (request.prompt !== null) {
    if (conversation) {
      const failure = await send(request, conversation, request.prompt);
      if (failure) return failure;
    } else {
      const created = await create(request, request.prompt);
      if ("kind" in created) return created;
      conversation = created;
      request.update(conversation);
    }
  }
  if (!conversation) return { kind: "completed" };
  return follow(request, conversation);
}

async function send(request: TurnRequest, conversation: Conversation, prompt: string): Promise<TurnResult | null> {
  const result = await run(request.launch, ["-p", "--cloud", conversation.id, "--output-format=json", ...BARE], {
    cwd: request.cwd,
    input: prompt,
    timeoutMs: 60_000,
  });
  let answer: Record<string, unknown> = {};
  try {
    answer = record(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? ""));
  } catch {
    // Not JSON: the CLI failed before it sent anything, and says why on stderr.
  }
  if (answer.ok === true) return null;
  const message = text(answer.error) || errorLine(result, "Claude Code couldn't send the message");
  const limit = findLimit(message);
  return limit ? { kind: "limited", ...limit } : { kind: "failed", message };
}

/** Starting a cloud session is only possible in the CLI's terminal interface, which can ask first. */
async function create(request: TurnRequest, prompt: string): Promise<Conversation | TurnResult> {
  assertArgument(prompt);
  const terminal = openTerminal(
    request.launch,
    [
      `--cloud=${prompt}`,
      ...(request.model && request.model !== "default" ? ["--model", request.model] : []),
      ...(request.effort ? ["--effort", request.effort] : []),
    ],
    { cwd: request.cwd, rows: 60 },
  );
  try {
    let deadline = Date.now() + CREATE_TIMEOUT_MS;
    let answered = "";
    // An abort doesn't end this loop: a session whose ID was not read would go on without anyone knowing.
    while (terminal.exitCode() === undefined) {
      if (Date.now() > deadline) {
        return {
          kind: "failed",
          message: `Claude Code didn't start a cloud session. ${lastWords(terminal.screen.text())}`,
        };
      }
      const dialog = findDialog(terminal.screen.text());
      if (dialog && dialog.title !== answered) {
        const allowed = await request.ask(dialog);
        if (request.signal.aborted) return { kind: "canceled" };
        answered = dialog.title;
        deadline = Date.now() + CREATE_TIMEOUT_MS;
        terminal.send(allowed ? dialog.allowKeys : dialog.denyKeys);
        if (!allowed) return { kind: "failed", message: "No cloud session was started, because you declined." };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const lines = terminal.screen.text();
    const said = lines.join("\n");
    const id = /\b(session_[A-Za-z0-9]+)\b/.exec(said)?.[1];
    if (id) return { id, url: `https://claude.ai/code/${id}` };
    const message = lastWords(lines) || "Claude Code didn't start a cloud session.";
    const limit = lines.map((line) => findLimit(line)).find(Boolean);
    return limit ? { kind: "limited", ...limit } : { kind: "failed", message };
  } finally {
    await terminal.close();
  }
}

function lastWords(lines: readonly string[]): string {
  return lines
    .map((line) => line.trim())
    .filter((line) => /[A-Za-z]{3}/.test(line))
    .slice(-4)
    .join(" ")
    .slice(0, 500);
}

async function follow(request: TurnRequest, start: Conversation): Promise<TurnResult> {
  let conversation = start;
  let wait = FIRST_POLL_MS;
  let failures = 0;
  const reader = new ClaudeReader(request.prompt !== null, conversation.cursor);
  while (true) {
    await sleep(wait, request.signal);
    if (request.signal.aborted) {
      // Stopping a turn that ran while Paseo was away: it may be over, with a reply nobody has seen.
      if (request.signal.reason === STOP && request.prompt === null) {
        const rows = await pull({ ...request, signal: undefined }, conversation.id).catch(() => []);
        const result = reader.read(rows, request.emit);
        if (reader.cursor !== conversation.cursor) request.update({ ...conversation, cursor: reader.cursor });
        if (result) return result;
      }
      return {
        kind: "canceled",
        notice:
          request.signal.reason === STOP
            ? `Claude Code can't stop a cloud session from here. It keeps working until you stop it at ${conversation.url}.`
            : undefined,
      };
    }
    let rows: Row[];
    try {
      rows = await pull(request, conversation.id);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= MAX_FAILED_POLLS) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
          kind: "failed",
          message: `Lost sight of the cloud session: ${reason} It may still be running at ${conversation.url}.`,
        };
      }
      wait = LONGEST_POLL_MS;
      continue;
    }
    const before = reader.cursor;
    const result = reader.read(rows, request.emit);
    if (reader.cursor !== before) {
      conversation = { ...conversation, cursor: reader.cursor, branch: reader.branch ?? conversation.branch };
      request.update(conversation);
      wait = FIRST_POLL_MS;
    } else {
      wait = Math.min(LONGEST_POLL_MS, wait * 1.5);
    }
    if (result) return result;
  }
}

type Row = Record<string, unknown>;

/** Turns a cloud session's transcript into timeline rows, once each, and says when the turn is over. */
export class ClaudeReader {
  cursor: string | undefined;
  branch: string | undefined;
  /** The message that starts this turn has been read. Until then the rows belong to an earlier turn. */
  private started: boolean;
  private readonly tools = new Map<string, { name: string; input: Row }>();

  constructor(waitForPrompt: boolean, cursor: string | undefined) {
    this.started = !waitForPrompt;
    this.cursor = cursor;
  }

  read(transcript: readonly Row[], emit: TurnRequest["emit"]): TurnResult | null {
    const rows = transcript.filter((row) => !isFiller(row));
    const known = this.cursor ? rows.findIndex((row) => row.uuid === this.cursor) : -1;
    // A tool that was running when the last read ended is named in the rows before the cursor.
    for (const row of rows.slice(0, known + 1)) this.remember(row);
    let last: Row | null = known >= 0 ? (rows[known] as Row) : null;
    for (const row of rows.slice(known + 1)) {
      this.remember(row);
      this.emit(row, emit);
      this.cursor = text(row.uuid);
      last = row;
    }
    return last && this.started ? this.ending(last) : null;
  }

  private remember(row: Row): void {
    const content = record(row.message).content;
    if (!Array.isArray(content)) return;
    for (const entry of content) {
      const block = record(entry);
      if (block.type === "tool_use")
        this.tools.set(text(block.id), { name: text(block.name), input: record(block.input) });
    }
  }

  private emit(row: Row, emit: TurnRequest["emit"]): void {
    const message = record(row.message);
    const content = message.content;
    if (row.type === "user") {
      const results = Array.isArray(content) ? content.map(record).filter((block) => block.type === "tool_result") : [];
      if (results.length === 0) {
        if (row.isMeta !== true) this.started = true;
        return;
      }
      for (const result of results) {
        const id = text(result.tool_use_id);
        const tool = this.tools.get(id);
        if (!tool || tool.name === "TodoWrite") continue;
        const output = contentText(result.content);
        this.noteBranch(tool, output);
        const failed = result.is_error === true;
        emit(
          toolItem(id, tool.name, toolDetail(tool.name, tool.input, output), failed ? "failed" : "completed", output),
        );
      }
      return;
    }
    // Limits and API errors become the turn's result.
    if (row.isApiErrorMessage === true) return;
    const blocks = Array.isArray(content) ? content.map(record) : [];
    for (const [index, block] of blocks.entries()) {
      const id = `${text(row.uuid)}:${index}`;
      if (block.type === "text" && text(block.text).trim()) {
        emit({ type: "assistant_message", id, text: text(block.text) });
      } else if (block.type === "thinking" && text(block.thinking).trim()) {
        emit({ type: "reasoning", id, text: text(block.thinking) });
      } else if (block.type === "tool_use") {
        const input = record(block.input);
        const todo = block.name === "TodoWrite" ? todoItem("todo", input.todos) : null;
        const name = text(block.name);
        emit(todo ?? toolItem(text(block.id), name, toolDetail(name, input, undefined), "running"));
      }
    }
  }

  private noteBranch(tool: { name: string; input: Row }, output: string): void {
    if (tool.name !== "Bash" || !/\bgit\s+push\b/.test(pick(tool.input, "command"))) return;
    // `git push` reports " * [new branch]  local -> remote" or "   old..new  local -> remote".
    this.branch = /\S+ -> ([\w./-]+)\s*$/m.exec(output)?.[1] ?? this.branch;
  }

  private ending(row: Row): TurnResult | null {
    const message = record(row.message);
    const said = contentText(message.content);
    // Someone stopped it in the browser.
    if (row.type === "user" && said.startsWith("[Request interrupted by user")) return { kind: "canceled" };
    if (row.type !== "assistant") return null;
    if (row.isApiErrorMessage === true) {
      const info = record(record(row.apiErrorParams).rate_limit_info);
      const limit = findLimit(said);
      if (row.apiError === "usage_limit_reached" || limit) {
        const resetsAt = typeof info.resetsAt === "number" ? info.resetsAt * 1000 : (limit?.resetsAt ?? null);
        return { kind: "limited", message: said, resetsAt };
      }
      return { kind: "failed", message: said || "The cloud session reported an error." };
    }
    const asked = (Array.isArray(message.content) ? message.content.map(record) : []).find(
      (block) => block.type === "tool_use" && /^(?:AskUserQuestion|ExitPlanMode)$/.test(text(block.name)),
    );
    if (asked) {
      return {
        kind: "completed",
        notice: "Claude is waiting for your answer. Reply here, or answer in the cloud session.",
      };
    }
    return message.stop_reason && message.stop_reason !== "tool_use" ? { kind: "completed" } : null;
  }
}

/**
 * In a copy made while a turn runs, the CLI closes the open tool call and adds a reply of its own.
 * Both get new UUIDs in every copy, so they can't be a cursor either.
 */
function isFiller(row: Row): boolean {
  const message = record(row.message);
  if (row.type === "assistant") return message.model === "<synthetic>" && row.isApiErrorMessage !== true;
  const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
  return blocks.some(
    (block) =>
      block.type === "tool_result" && contentText(block.content).startsWith("[Tool call result not in this copy"),
  );
}

const HOOKS = JSON.stringify({
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: 'cat > "$PASEO_CLOUD_HOOK"; exit 2' }] }],
  },
});

/**
 * Read a cloud session's transcript. `--teleport` loads it into a local session, and a hook that
 * refuses the prompt ends that session before any model is asked. The local copy is then deleted.
 */
async function pull(
  request: Pick<TurnRequest, "launch" | "cwd"> & { signal: AbortSignal | undefined },
  id: string,
): Promise<Row[]> {
  const mirror = await mirrorOf(request.launch, request.cwd);
  const seen = join(await dataDir("claude"), `${randomUUID()}.json`);
  try {
    const result = await run(
      request.launch,
      ["-p", "--teleport", id, "--settings", HOOKS, "--output-format=json", ...BARE],
      {
        cwd: mirror,
        input: "sync",
        timeoutMs: 60_000,
        signal: request.signal,
        env: { PASEO_CLOUD_HOOK: seen, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    let hook: Row;
    try {
      hook = record(JSON.parse(await readFile(seen, "utf8")));
    } catch {
      throw new Error(errorLine(result, "Claude Code couldn't read the cloud session"));
    }
    const path = text(hook.transcript_path);
    const rows = (await readFile(path, "utf8")).split("\n").flatMap((line) => {
      if (!line) return [];
      const row = record(JSON.parse(line));
      const wanted = row.remoteSourced === true && (row.type === "user" || row.type === "assistant");
      return wanted && row.isSidechain !== true ? [row] : [];
    });
    // Only the copy this run made, never a session of the user's.
    if (basename(path) === `${text(hook.session_id)}.jsonl` && basename(dirname(path)).includes("paseo-cloud-claude")) {
      await rm(path, { force: true });
    }
    return rows;
  } finally {
    await rm(seen, { force: true });
  }
}

/**
 * `--teleport` only runs in a checkout of the session's repository, and would switch its branch. An
 * empty repository with the same remote passes that check and leaves the user's checkout alone.
 */
async function mirrorOf(launch: Launch, cwd: string): Promise<string> {
  const git: Launch = { command: "git", args: [], env: launch.env };
  const origin = (await run(git, ["config", "--get", "remote.origin.url"], { cwd, timeoutMs: 10_000 })).stdout.trim();
  if (!origin) return dataDir("claude", "none");
  const remote = withoutCredentials(origin);
  const mirror = await dataDir("claude", createHash("sha256").update(remote).digest("hex").slice(0, 16));
  const known = await run(git, ["config", "--local", "--get", "remote.origin.url"], { cwd: mirror, timeoutMs: 10_000 });
  if (known.stdout.trim() !== remote) {
    await run(git, ["init", "--quiet"], { cwd: mirror, timeoutMs: 10_000 });
    await run(git, ["config", "--local", "remote.origin.url", remote], { cwd: mirror, timeoutMs: 10_000 });
  }
  return mirror;
}

export function withoutCredentials(remote: string): string {
  return remote.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
}
