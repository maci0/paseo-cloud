import type { ProviderModel, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { toolItem } from "../items";
import { findLimit } from "../limits";
import { dataDir } from "../paths";
import { assertArgument, MAX_ARGUMENT_BYTES, run } from "../process";
import { findDialog, openTerminal, type Terminal } from "../terminal";
import { type Backend, type Launch, STOP, type TurnRequest, type TurnResult } from "../types";
import { withoutCredentials } from "./claude";

/**
 * The CLI refuses remote agents in its print and hub modes, and its agent protocol accepts the flag but
 * runs the agent on this machine. Only the terminal interface runs one remotely, so its screen is read.
 */
export const antigravity: Backend = {
  family: "antigravity",
  id: "antigravity-cloud",
  label: "Antigravity Cloud",
  description: "Antigravity remote agents (beta: read from the CLI's screen)",
  icon: "assets/antigravity.svg",
  command: "agy",
  docsUrl: "https://antigravity.google/docs/cli",
  images: "never",
  switchesModel: true,
  attaches: "again",
  // Reserve room for `withRepository` prepended to the first remote prompt.
  maxPromptBytes: MAX_ARGUMENT_BYTES - 4_096,
  models,
  run: turn,
};

const POLL_MS = 500;
/** How long the screen has to stay finished: it says so for a moment between two steps. */
const SETTLE_MS = 2_500;
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 10_000;
const LEAVE_TIMEOUT_MS = 6_000;

async function models(launch: Launch): Promise<ProviderModel[]> {
  const result = await run(launch, ["--remote-agent", "models"], {
    cwd: await dataDir("antigravity"),
    timeoutMs: 30_000,
  });
  return result.stdout.split("\n").flatMap((line) => {
    const [id, label] = line.split("\t");
    return id && label && /^[\w.-]+$/.test(id) ? [{ id, label: label.trim() }] : [];
  });
}

async function turn(request: TurnRequest): Promise<TurnResult> {
  if (request.conversation) return converse(request, request.prompt);
  if (request.prompt === null) return { kind: "completed" };
  return converse(request, await withRepository(request, request.prompt));
}

/** A remote machine starts without a repository, so the first message says which one is meant. */
async function withRepository(request: TurnRequest, prompt: string): Promise<string> {
  const git: Launch = { command: "git", args: [], env: request.launch.env };
  const read = async (...args: string[]) =>
    (await run(git, args, { cwd: request.cwd, timeoutMs: 10_000 })).stdout.trim();
  const origin = await read("config", "--get", "remote.origin.url");
  if (!origin) return prompt;
  const branch = await read("branch", "--show-current");
  const remote = withoutCredentials(origin);
  return `This is about the repository ${remote}${branch ? `, branch ${branch}` : ""}. Clone it first if this machine doesn't have it and the task needs it.\n\n${prompt}`;
}

async function converse(request: TurnRequest, prompt: string | null): Promise<TurnResult> {
  if (prompt !== null) assertArgument(prompt);
  // An empty folder of this plugin: the remote agent can't reach it, and the CLI asks to trust it once.
  const cwd = await dataDir("antigravity");
  const terminal = openTerminal(
    request.launch,
    [
      "--remote-agent",
      ...(request.model ? ["--model", request.model] : []),
      ...(request.conversation ? ["--conversation", request.conversation.id] : []),
      ...(prompt === null ? [] : [`--prompt-interactive=${prompt}`]),
    ],
    { cwd, rows: 200 },
  );
  try {
    const result = await watch(request, terminal, prompt);
    const id = await leave(terminal);
    if (id && id !== request.conversation?.id) request.update({ ...request.conversation, id });
    return result;
  } finally {
    await terminal.close();
  }
}

async function watch(request: TurnRequest, terminal: Terminal, prompt: string | null): Promise<TurnResult> {
  let deadline = Date.now() + START_TIMEOUT_MS;
  let idleSince: number | null = null;
  let stopping = false;
  let trusted = false;
  const shown = new Map<number, string>();
  while (true) {
    const lines = terminal.screen.text();
    const view = readScreen(lines, prompt, request.message);
    if (request.signal.aborted && !stopping) {
      if (request.signal.reason !== STOP) {
        // Until the message is sent there is nothing to come back to.
        if (view.state === "running" || Date.now() > deadline) return { kind: "canceled" };
      } else if (view.state === "running" || view.items.length > 0) {
        stopping = true;
        deadline = Date.now() + STOP_TIMEOUT_MS;
        terminal.send("\u001b");
      }
    }
    const dialog = trusted ? null : findDialog(lines);
    if (dialog && /\btrust\b/i.test(`${dialog.title} ${dialog.description}`)) {
      trusted = true;
      terminal.send(dialog.allowKeys);
    }
    for (const [index, item] of view.items.entries()) {
      const key = JSON.stringify(item);
      if (shown.get(index) === key) continue;
      shown.set(index, key);
      request.emit(rowOf(`${request.turnKey}:${index}`, item));
    }
    if (view.state === "running") {
      idleSince = null;
      if (!stopping) deadline = Number.POSITIVE_INFINITY;
    } else if (view.state === "idle") {
      idleSince ??= Date.now();
      if (stopping) return { kind: "canceled" };
      if (Date.now() - idleSince >= SETTLE_MS && (view.items.length > 0 || view.error)) {
        const limit = view.error ? findLimit(view.error) : null;
        if (limit) return { kind: "limited", ...limit };
        return view.error ? { kind: "failed", message: view.error } : { kind: "completed" };
      }
    }
    if (terminal.exitCode() !== undefined) {
      return stopping
        ? { kind: "canceled" }
        : { kind: "failed", message: `Antigravity stopped. ${lastLines(lines)}`.trim() };
    }
    if (Date.now() > deadline) {
      if (stopping) return { kind: "canceled", notice: "Antigravity didn't confirm that it stopped." };
      return { kind: "failed", message: `Antigravity didn't start a remote agent. ${lastLines(lines)}`.trim() };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Ends the interface but not the remote agent. Only then does the CLI name the conversation. */
async function leave(terminal: Terminal): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    terminal.send("\u0004");
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  for (const until = Date.now() + LEAVE_TIMEOUT_MS; Date.now() < until; ) {
    const id = /--conversation[= ]([\w-]{8,})/.exec(terminal.screen.text().slice(-6).join("\n"))?.[1];
    if (id) return id;
    if (terminal.exitCode() !== undefined) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function lastLines(lines: readonly string[]): string {
  return lines
    .filter((line) => /[A-Za-z]{3}/.test(line))
    .slice(-3)
    .map((line) => line.trim())
    .join(" ")
    .slice(0, 300);
}

export type ScreenItem = { kind: "text"; text: string } | { kind: "step"; label: string; running: boolean };

export interface ScreenView {
  state: "running" | "idle" | "starting";
  items: ScreenItem[];
  error: string | null;
}

export function rowOf(id: string, item: ScreenItem): ProviderTimelineItem {
  if (item.kind === "text") return { type: "assistant_message", id, text: item.text };
  const status = item.running ? "running" : "completed";
  const command = /^(?:Ran|Running) \((.*)\)$/.exec(item.label)?.[1];
  return command === undefined
    ? toolItem(id, "step", { type: "plain_text", label: item.label }, status)
    : toolItem(id, "shell", { type: "shell", command }, status);
}

const RULE = /^─{20,}$/;
/** Lines about the interface: spinners, tips, announcements, folded thoughts, a stopped turn. */
const CHROME = /^\s*(?:[\u2800-\u28ff]\s|└ Tip:|┃|⎿\s+Interrupted ·|[▸▾] Thought Process\s*$)/;
const LOADING = /^\s*[\u2800-\u28ff]?\s*Loading conversation/;
/** A step is one folded line. Its output isn't shown, and the text under it is the reply. */
const STEP = /^\s*([●○]) (.*?)(?: \(ctrl\+o to expand\))?$/;

/**
 * The rows of the turn that `prompt` started, or of the last turn when it is null, from the CLI's screen.
 * `message` is what the prompt ends with.
 */
export function readScreen(lines: readonly string[], prompt: string | null, message: string): ScreenView {
  const trimmed = lines.map((line) => line.trimEnd());
  const last = trimmed.findLastIndex((line) => line.trim());
  const footer = trimmed[last] ?? "";
  const running = /\besc to cancel\b/.test(footer) || trimmed.slice(-30).some((line) => LOADING.test(line));
  const idle = /^\s*\? for shortcuts\b/.test(footer);
  const state = running ? "running" : idle ? "idle" : "starting";
  if (state === "starting") return { state, items: [], error: null };
  // Only a message of the user starts at the left edge.
  const wanted = prompt === null ? null : squash(prompt);
  const start = trimmed.findLastIndex(
    (line) => line.startsWith("> ") && (wanted === null || wanted.startsWith(squash(line.slice(2)))),
  );
  if (start === -1) return { state, items: [], error: null };
  // A rule ends each turn: the next message has one above it, and so does the input box.
  const rule = trimmed.findIndex((line, index) => index > start && RULE.test(line));
  const end = rule === -1 ? trimmed.length : rule;
  const from = afterMessage(trimmed, start, end, message);
  const items: ScreenItem[] = [];
  let error: string | null = null;
  let reply: string[] = [];
  const close = () => {
    const said = dedent(reply);
    if (said) items.push({ kind: "text", text: said });
    reply = [];
  };
  for (const line of trimmed.slice(from, end)) {
    if (CHROME.test(line)) continue;
    const step = STEP.exec(line);
    if (step) {
      close();
      items.push({ kind: "step", label: step[2] as string, running: step[1] === "○" });
    } else if (/^\s*⚠/.test(line)) {
      close();
      error = line.replace(/^\s*⚠\ufe0f?\s*/, "").trim();
    } else if (error === null || !/^\s*Error ID:/.test(line)) {
      reply.push(line);
    }
  }
  close();
  return { state, items, error };
}

/** The rest of a long message is indented under its first line, like the reply that follows. */
function afterMessage(lines: readonly string[], start: number, end: number, message: string): number {
  const ending = squash(message).slice(-400);
  let read = "";
  for (let index = start; index < end; index += 1) {
    read += squash((lines[index] as string).slice(2));
    if (read.endsWith(ending)) return index + 1;
  }
  return start + 1;
}

function squash(value: string): string {
  return value.replace(/\s+/g, "");
}

function dedent(lines: readonly string[]): string {
  const filled = lines.filter((line) => line.trim());
  const indent = Math.min(...filled.map((line) => line.length - line.trimStart().length));
  return lines
    .map((line) => line.slice(Number.isFinite(indent) ? indent : 0))
    .join("\n")
    .trim();
}
