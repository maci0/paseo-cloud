import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { expect, test } from "bun:test";
import { ClaudeReader, withoutCredentials } from "../server/backends/claude";
import { CodexEvents } from "../server/backends/codex";
import { GrokEvents } from "../server/backends/grok";
import { findLimit } from "../server/limits";

function collect() {
  const rows = new Map<string, ProviderTimelineItem>();
  return { rows, emit: (item: ProviderTimelineItem) => void rows.set(item.id, item) };
}

const user = (uuid: string, content: unknown) => ({ type: "user", uuid, message: { content } });
const assistant = (uuid: string, content: unknown[], stop: string | null = "end_turn", more = {}) => ({
  type: "assistant",
  uuid,
  message: { content, stop_reason: stop },
  ...more,
});
const bash = { type: "tool_use", id: "t1", name: "Bash", input: { command: "git push -u origin HEAD" } };

test("a Claude transcript becomes rows once, across reads, and ends with the reply", () => {
  const { rows, emit } = collect();
  const reader = new ClaudeReader(true, undefined);
  const transcript: object[] = [user("u1", "hi"), assistant("a1", [bash], "tool_use")];
  expect(reader.read(transcript as never, emit)).toBeNull();
  expect(rows.get("t1")).toMatchObject({ status: "running" });
  transcript.push(
    user("u2", [
      { type: "tool_result", tool_use_id: "t1", content: " * [new branch]      HEAD -> claude/fix-1", is_error: false },
    ]),
    assistant("a2", [{ type: "text", text: "done" }]),
  );
  rows.clear();
  expect(reader.read(transcript as never, emit)).toEqual({ kind: "completed" });
  expect([...rows.keys()]).toEqual(["t1", "a2:0"]);
  expect(rows.get("t1")).toMatchObject({ status: "completed", detail: { type: "shell" } });
  expect(reader).toMatchObject({ cursor: "a2", branch: "claude/fix-1" });
  expect(new ClaudeReader(false, "a2").read(transcript as never, emit)).toEqual({ kind: "completed" });
});

test("a follow-up to Claude isn't over until its own message has been read", () => {
  const reader = new ClaudeReader(true, "a1");
  const earlier = [user("u1", "hi"), assistant("a1", [{ type: "text", text: "old" }])];
  expect(reader.read(earlier as never, () => {})).toBeNull();
  expect(
    reader.read([...earlier, assistant("a2", [{ type: "text", text: "older turn ends" }])] as never, () => {}),
  ).toBeNull();
  const rest = [...earlier, user("u2", "more"), assistant("a3", [{ type: "text", text: "new" }])];
  expect(new ClaudeReader(true, "a1").read(rest as never, () => {})).toEqual({ kind: "completed" });
});

test("a Claude session copied in the middle of a tool call isn't finished", () => {
  const { rows, emit } = collect();
  const reader = new ClaudeReader(false, undefined);
  const soFar = [user("u1", "hi"), assistant("a1", [bash], "tool_use")];
  const filler = (id: string) => [
    user(`${id}-1`, [
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: "[Tool call result not in this copy: this session was",
        is_error: true,
      },
    ]),
    {
      ...assistant(`${id}-2`, []),
      message: {
        model: "<synthetic>",
        content: [{ type: "text", text: "No response requested." }],
        stop_reason: "stop_sequence",
      },
    },
  ];
  expect(reader.read([...soFar, ...filler("x")] as never, emit)).toBeNull();
  expect(reader.cursor).toBe("a1");
  expect(reader.read([...soFar, ...filler("y")] as never, emit)).toBeNull();
  expect([...rows]).toHaveLength(1);
  expect(rows.get("t1")).toMatchObject({ status: "running" });
});

test("Claude's limit carries its reset time and isn't shown as a reply", () => {
  const { rows, emit } = collect();
  const text = "You've hit your 5-hour limit · resets 12pm (UTC)";
  const row = assistant("a1", [{ type: "text", text }], "stop_sequence", {
    isApiErrorMessage: true,
    apiError: "usage_limit_reached",
    apiErrorParams: { rate_limit_info: { resetsAt: 1798459200 } },
  });
  const result = new ClaudeReader(true, undefined).read([user("u1", "hi"), row] as never, emit);
  expect(result).toEqual({ kind: "limited", message: text, resetsAt: 1798459200000 });
  expect(rows.size).toBe(0);
});

test("Claude's question to the user ends the turn with a notice", () => {
  const ask = assistant("a1", [{ type: "tool_use", id: "q", name: "AskUserQuestion", input: {} }], "tool_use");
  const result = new ClaudeReader(true, undefined).read([user("u1", "hi"), ask] as never, () => {});
  expect(result).toMatchObject({ kind: "completed", notice: expect.stringContaining("waiting for your answer") });
});

test("Codex events keep one row per item and turn", () => {
  const { rows, emit } = collect();
  const events = new CodexEvents({ turnKey: "k", emit });
  for (const event of [
    { type: "thread.started", thread_id: "th" },
    { type: "item.started", item: { id: "item_0", type: "command_execution", command: "ls", status: "in_progress" } },
    {
      type: "item.completed",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "ls",
        aggregated_output: "a",
        exit_code: 2,
        status: "failed",
      },
    },
    { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "ok" } },
    { type: "turn.completed" },
  ])
    events.line(JSON.stringify(event));
  events.line("not json");
  expect(events).toMatchObject({ threadId: "th", completed: true, error: null });
  expect(rows.get("k:item_0")).toMatchObject({ status: "failed", detail: { command: "ls", output: "a", exitCode: 2 } });
  expect(rows.get("k:item_1")).toMatchObject({ type: "assistant_message", text: "ok" });
});

const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } });

test("a Grok turn read live and replayed later has the same rows", () => {
  const live = collect();
  const events = new GrokEvents("bc", live.emit);
  events.update(chunk("user_message_chunk", "one"));
  events.update(chunk("agent_message_chunk", "old"));
  events.loaded(false);
  expect(live.rows.size).toBe(0);
  events.prompted();
  events.update(chunk("agent_thought_chunk", "th"));
  events.update(chunk("agent_thought_chunk", "ink"));
  const call = { toolCallId: "c\n1", _meta: { "x.ai/tool": { name: "run_terminal_command" } } };
  events.update({ ...call, sessionUpdate: "tool_call", rawInput: { command: "ls" } });
  events.update({
    ...call,
    sessionUpdate: "tool_call_update",
    status: "completed",
    rawOutput: { output_for_prompt: "a", exit_code: 0 },
  });
  events.update(chunk("agent_message_chunk", "new"));

  const again = collect();
  const replay = new GrokEvents("bc", again.emit);
  for (const [kind, text] of [
    ["user", "one"],
    ["agent", "old"],
    ["user", "two"],
  ] as const)
    replay.update(chunk(`${kind}_message_chunk`, text));
  replay.update(chunk("agent_thought_chunk", "think"));
  replay.update({
    ...call,
    sessionUpdate: "tool_call",
    status: "completed",
    rawInput: { command: "ls" },
    rawOutput: { output_for_prompt: "a", exit_code: 0 },
  });
  replay.update(chunk("agent_message_chunk", "new"));
  replay.loaded(true);
  expect([...again.rows]).toEqual([...live.rows]);
  expect(live.rows.get("c_1")).toMatchObject({ detail: { command: "ls", output: "a", exitCode: 0 } });
});

test("limits are told from ordinary text", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  expect(findLimit("⚠ Third-party quota reached. Please switch. Resets in 1h30m0s.", { now })?.resetsAt).toBe(
    now + 5_400_000,
  );
  expect(findLimit("You've hit your usage limit. Upgrade to Pro.")).not.toBeNull();
  expect(findLimit("Error: Your workspace is out of credits")).not.toBeNull();
  expect(findLimit("The rate limiter has a usage limit of 5.")).toBeNull();
  expect(findLimit("You have reached the usage limit for this model", { loose: true })).not.toBeNull();
});

test("a remote's credentials are dropped", () => {
  expect(withoutCredentials("https://user:token@github.com/a/b.git")).toBe("https://github.com/a/b.git");
  expect(withoutCredentials("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
});
