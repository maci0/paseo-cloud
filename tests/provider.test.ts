import type { ProviderEvent, ProviderInput, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../server/accounts";
import { createCloudProvider } from "../server/provider";
import { type CloudRecord, Records } from "../server/records";
import { type Backend, STOP, type TurnRequest, type TurnResult } from "../server/types";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "paseo-cloud-"));
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      version: 1,
      defaults: { grok: "one" },
      accounts: ["one", "two"].map((id) => ({
        id,
        label: id.toUpperCase(),
        family: "grok",
        auth: "subscription",
        home: `/homes/${id}`,
        signedIn: true,
        disabled: false,
      })),
    }),
  );
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const records = () => new Records(() => join(directory, "agents"));

type Script = (turn: TurnRequest) => TurnResult | Promise<TurnResult>;

const done: TurnResult = { kind: "completed" };
const reply = (turn: TurnRequest, text: string) =>
  turn.emit({ type: "assistant_message", id: `${turn.turnKey}:reply`, text });
const untilAborted = (turn: TurnRequest) =>
  new Promise<void>((resolve) => {
    if (turn.signal.aborted) resolve();
    turn.signal.addEventListener("abort", () => resolve(), { once: true });
  });

async function open(scripts: Script[], given?: ProviderPersistence, more: Partial<Backend> = {}) {
  const turns: TurnRequest[] = [];
  const backend: Backend = {
    family: "grok",
    id: "test-cloud",
    label: "Test Cloud",
    description: "",
    icon: "",
    command: "test",
    docsUrl: "https://example.com",
    images: "follow-up",
    switchesModel: false,
    attaches: "again",
    models: async () => [{ id: "m1", label: "M1", isDefault: true }],
    async run(turn) {
      turns.push(turn);
      const script = scripts.shift();
      if (!script) throw new Error("Unexpected turn");
      return script(turn);
    },
    ...more,
  };
  const provider = createCloudProvider(backend, new Accounts(() => directory), records());
  const connection = await provider.connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "prompt.image",
      "session.configure",
      "session.metrics",
      "session.persistence",
      "permission",
    ],
    launch: { command: "test", args: [], env: { PATH: "/bin" } },
  } as never);
  const events: ProviderEvent[] = [];
  let changed = () => {};
  connection.onEvent((event) => {
    events.push(event);
    changed();
  });
  async function until<T>(find: () => T | undefined | false): Promise<T> {
    for (const end = Date.now() + 2_000; Date.now() < end; ) {
      const found = find();
      if (found) return found;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        changed = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    throw new Error(`Timed out. ${JSON.stringify(events.slice(-3))}`);
  }
  let requests = 0;
  const send = (input: object) => connection.send({ sessionId: "s", ...input } as ProviderInput);
  async function ask(input: object): Promise<ProviderEvent> {
    requests += 1;
    const requestId = `r${requests}`;
    await send({ ...input, requestId });
    return until(() =>
      events.find((event) => "requestId" in event && event.requestId === requestId && event.type !== "session.opened"),
    );
  }
  const turnEnd = (count: number) =>
    until(() => events.filter((event) => event.type === "session.turn" && event.state !== "started")[count - 1]);
  await ask({
    type: "session.open",
    config: { cwd: "/work", env: {}, providerOptions: {}, settings: {} },
    history: given ? "skip" : "replay",
    ...(given ? { persistence: given } : {}),
  });
  const opened = events.find((event) => event.type === "session.opened");
  const persistence = opened?.type === "session.opened" ? opened.persistence : undefined;
  return {
    connection,
    events,
    turns,
    send,
    ask,
    until,
    turnEnd,
    prompt: (text: string, id = text) =>
      send({
        type: "session.prompt",
        prompt: { clientMessageId: id, input: { type: "message", content: [{ type: "text", text }] } },
      }),
    account: (id: string) => ask({ type: "session.configure", changes: { providerOptions: { account: id } } }),
    persistence,
    saved: () => records().read((persistence as unknown as { data: { key: string } }).data.key) as CloudRecord,
    notes: () =>
      events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "notification" ? [event.item.message] : [],
      ),
  };
}

const begin =
  (id: string, branch?: string): Script =>
  (turn) => {
    turn.update({ id, url: `https://cloud.example/${id}`, ...(branch ? { branch } : {}) });
    reply(turn, `done by ${id}`);
    return done;
  };

test("a follow-up stays in the conversation and on the account that has it", async () => {
  const session = await open([begin("c1"), () => done]);
  await session.prompt("first");
  expect(await session.turnEnd(1)).toMatchObject({ state: "completed" });
  await session.prompt("second");
  await session.turnEnd(2);
  expect(session.turns[0]).toMatchObject({ conversation: null, prompt: "first", message: "first" });
  expect(session.turns[1]).toMatchObject({ conversation: { id: "c1" }, prompt: "second" });
  expect(session.turns.map((turn) => turn.launch.env.GROK_HOME)).toEqual(["/homes/one", "/homes/one"]);
  expect(session.notes()).toEqual([]);
});

test("picking another account continues the work there in a new conversation", async () => {
  const session = await open([begin("c1", "fix/one"), begin("c2")]);
  await session.prompt("first");
  await session.turnEnd(1);
  expect(await session.account("two")).toMatchObject({ type: "request.completed" });
  await session.prompt("second");
  await session.turnEnd(2);
  const moved = session.turns[1] as TurnRequest;
  expect(moved).toMatchObject({ conversation: null, message: "second", launch: { env: { GROK_HOME: "/homes/two" } } });
  expect(moved.prompt).toContain("[user] first\n[agent] done by c1");
  expect(moved.prompt).toContain("`fix/one`");
  expect(moved.prompt).toEndWith("\nsecond");
  expect(session.notes()).toEqual([
    "Moved from ONE to TWO in a new cloud session. It starts from the branch fix/one. Changes that weren't pushed stay behind. The old session stays at https://cloud.example/c1.",
  ]);
  expect(session.saved()).toMatchObject({ accountId: "two", conversation: { id: "c2" }, turn: null });
});

test("/account lists the accounts and moves the conversation without a turn", async () => {
  const session = await open([begin("c1"), begin("c2")]);
  let sent = 0;
  const command = async (text: string) => {
    sent += 1;
    const id = `command${sent}`;
    await session.send({
      type: "session.prompt",
      prompt: { clientMessageId: id, input: { type: "command", name: "account", arguments: text } },
    });
    return session.until(() =>
      session.events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === id),
    );
  };
  await session.prompt("first");
  await session.turnEnd(1);
  expect(await command("")).toMatchObject({ result: { type: "completed" } });
  expect(session.notes()).toEqual(["Account: auto, now on ONE.\n- ONE (one): ready\n- TWO (two): ready"]);
  expect(await command("three")).toMatchObject({ result: { type: "failed" } });
  await command("tw");
  expect(session.notes().at(-1)).toBe("Your next message continues on TWO, in a new cloud session.");
  expect(session.turns).toHaveLength(1);
  await session.prompt("second");
  await session.turnEnd(2);
  expect(session.saved()).toMatchObject({ accountId: "two", conversation: { id: "c2" } });
});

test("at a limit, auto continues the same message on the next account", async () => {
  const session = await open([
    begin("c1"),
    (turn) => {
      reply(turn, "half way");
      return { kind: "limited", message: "You've hit your usage limit.", resetsAt: Date.now() + 3_600_000 };
    },
    begin("c2"),
  ]);
  await session.prompt("first");
  await session.turnEnd(1);
  await session.prompt("second");
  expect(await session.turnEnd(2)).toMatchObject({ state: "completed" });
  expect(session.turns[2]?.launch.env.GROK_HOME).toBe("/homes/two");
  expect(session.turns[2]?.prompt).toContain("[agent] half way");
  expect(session.turns[2]?.prompt).toEndWith("\nsecond");
  expect(session.events.filter((event) => event.type === "session.turn" && event.state === "started")).toHaveLength(2);
  expect(session.notes()).toHaveLength(2);
});

test("at a limit, a picked account and the last account end the turn with the reason", async () => {
  const limited: Script = () => ({ kind: "limited", message: "You've hit your usage limit.", resetsAt: null });
  const picked = await open([limited]);
  await picked.account("one");
  await picked.prompt("first");
  expect(await picked.turnEnd(1)).toMatchObject({
    state: "failed",
    error: { message: expect.stringContaining("Pick another account") },
  });
  const auto = await open([limited, limited]);
  await auto.prompt("first");
  expect(await auto.turnEnd(1)).toMatchObject({ state: "failed", error: { message: expect.stringContaining("TWO") } });
  expect(auto.turns).toHaveLength(2);
});

test("a turn left running is followed after a restart, with the same rows and no second record", async () => {
  const before = await open([
    async (turn) => {
      turn.update({ id: "c1" });
      reply(turn, "work");
      await untilAborted(turn);
      return { kind: "canceled" };
    },
  ]);
  await before.prompt("first");
  await before.until(() =>
    before.events.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message"),
  );
  await before.connection.close();
  const key = before.turns[0]?.turnKey as string;
  expect(before.saved()).toMatchObject({ turn: key, conversation: { id: "c1" } });
  expect(before.events.some((event) => event.type === "session.turn" && event.state !== "started")).toBe(false);

  const after = await open(
    [
      (turn) => {
        reply(turn, "work, finished");
        return done;
      },
    ],
    before.persistence,
  );
  await after.turnEnd(1);
  expect(after.turns[0]).toMatchObject({ prompt: null, message: "first", turnKey: key, conversation: { id: "c1" } });
  expect(after.saved()).toMatchObject({
    turn: null,
    history: [
      { role: "user", text: "first" },
      { role: "agent", text: "work, finished" },
    ],
  });
});

test("a message to an agent whose turn ran on shows that turn first", async () => {
  const key = randomUUID();
  records().write(key, { conversation: { id: "c1" }, accountId: "one", turn: "k:0", history: [] });
  const session = await open(
    [
      async (turn) => {
        await untilAborted(turn);
        reply(turn, "missed");
        return done;
      },
      begin("c1"),
    ],
    { version: 1, data: { key } },
  );
  await session.prompt("next");
  await session.turnEnd(2);
  expect(session.turns[0]?.signal.reason).toBe(STOP);
  expect(session.saved().history.map((entry) => entry.text)).toEqual(["missed", "next", "done by c1"]);
});

test("a turn that can't be followed says so instead of staying silent", async () => {
  const saved = (conversation: { id: string } | null) => {
    const key = randomUUID();
    records().write(key, { conversation, accountId: "one", turn: "k:0", history: [] });
    return { version: 1, data: { key } };
  };
  const unfollowed = await open([], saved({ id: "c1" }), { attaches: "never" });
  await unfollowed.until(() => unfollowed.notes().length > 0);
  expect(unfollowed.notes()[0]).toContain("may have finished");
  const lost = await open([], saved(null));
  await lost.until(() => lost.notes().length > 0);
  expect(lost.notes()[0]).toContain("confirmed the start");
  expect(lost.saved()).toMatchObject({ turn: null });
  const gone = await open([], { version: 1, data: { key: randomUUID() } });
  await gone.until(() => gone.notes().length > 0);
  expect(gone.notes()[0]).toContain("is gone");
});

test("a question of the CLI is a permission, and stopping the turn answers it with no", async () => {
  const answers: boolean[] = [];
  const question = { title: "Upload?", allow: "Yes", deny: "No" };
  const asks: Script = async (turn) => {
    answers.push(await turn.ask(question));
    return turn.signal.aborted ? { kind: "canceled" } : done;
  };
  const session = await open([asks, asks]);
  await session.prompt("first");
  const request = await session.until(() => session.events.find((event) => event.type === "session.permission"));
  if (request.type !== "session.permission") throw new Error("unreachable");
  await session.send({ type: "session.permission", permissionId: request.request.id, response: { behavior: "allow" } });
  expect(await session.turnEnd(1)).toMatchObject({ state: "completed" });
  await session.prompt("second");
  await session.until(() => session.events.filter((event) => event.type === "session.permission").length === 2);
  await session.ask({ type: "session.interrupt" });
  expect(await session.turnEnd(2)).toMatchObject({ state: "canceled" });
  expect(session.turns[1]?.signal.reason).toBe(STOP);
  expect(answers).toEqual([true, false]);
  expect(session.events.filter((event) => event.type === "session.permission_resolved")).toHaveLength(2);
});

test("a turn stopped before it starts never reaches the cloud", async () => {
  const session = await open([]);
  await session.prompt("first");
  await session.ask({ type: "session.interrupt" });
  expect(await session.turnEnd(1)).toMatchObject({ state: "canceled" });
  expect(session.turns).toHaveLength(0);
});

test("settings that can't apply are refused", async () => {
  const session = await open([begin("c1")]);
  expect(await session.account("three")).toMatchObject({ type: "request.failed" });
  await session.prompt("first");
  await session.turnEnd(1);
  const change = await session.ask({ type: "session.configure", changes: { model: "m2" } });
  expect(change).toMatchObject({
    type: "request.failed",
    error: { message: expect.stringContaining("keeps the model") },
  });
});

test("an image in the first message is refused when the CLI can't send it", async () => {
  const session = await open([]);
  await session.send({
    type: "session.prompt",
    prompt: {
      clientMessageId: "i",
      input: {
        type: "message",
        content: [
          { type: "text", text: "see" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
    },
  });
  expect(
    await session.until(() => session.events.find((event) => event.type === "session.prompt_result")),
  ).toMatchObject({
    result: { type: "failed", error: { message: expect.stringContaining("only after the first message") } },
  });
});

test("an unfinished step is closed with its turn", async () => {
  const session = await open([
    (turn) => {
      turn.emit({
        type: "tool_call",
        id: "t",
        callId: "t",
        name: "shell",
        detail: { type: "shell", command: "ls" },
        status: "running",
        error: null,
      });
      return { kind: "failed", message: "gone" };
    },
  ]);
  await session.prompt("first");
  await session.turnEnd(1);
  expect(session.events.findLast((event) => event.type === "timeline.item")).toMatchObject({
    item: { status: "canceled" },
  });
});

test("opening a new session fails before committing when no cloud account can run", async () => {
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      version: 1,
      defaults: {},
      accounts: [
        {
          id: "one",
          label: "ONE",
          family: "grok",
          auth: "subscription",
          home: "/homes/one",
          signedIn: false,
          disabled: false,
        },
      ],
    }),
  );
  const provider = createCloudProvider(
    {
      family: "grok",
      id: "test-cloud",
      label: "Test Cloud",
      description: "",
      icon: "",
      command: "test",
      docsUrl: "https://example.com",
      images: "follow-up",
      switchesModel: false,
      attaches: "again",
      models: async () => [{ id: "m1", label: "M1", isDefault: true }],
      run: async () => done,
    },
    new Accounts(() => directory),
    records(),
  );
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
    launch: { command: "test", args: [], env: { PATH: "/bin" } },
  } as never);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-no-acct",
    sessionId: "s-no-acct",
    config: { cwd: "/repo", env: {}, settings: {}, mcpServers: {}, persist: true },
    history: "skip",
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(events.find((event) => event.type === "request.failed" && event.requestId === "open-no-acct")).toBeDefined();
});

test("reopening a switched session before its first turn does not warn that its record is gone", async () => {
  const first = await open([]);
  await first.connection.close();
  const second = await open([], first.persistence);
  expect(second.notes()).toEqual([]);
});

test("chat_history handoff precedes the user message, trims to argv limit, and publishes branch updates", async () => {
  const session = await open(
    [
      (turn) => {
        turn.update({ id: "c1", url: "https://cloud.example/c1" });
        reply(turn, "done");
        turn.update({ id: "c1", url: "https://cloud.example/c1", branch: "cloud/feat-1" });
        return done;
      },
    ],
    undefined,
    { maxPromptBytes: 1_000 },
  );
  const hugeHistory = [
    "<chat-history-summary>",
    "Chat history from this Paseo conversation before switching from claude to grok-cloud.",
    "",
    ...Array.from({ length: 80 }, (_, index) => `User: earlier line ${index} ${"x".repeat(30)}`),
    "Assistant: most recent local answer",
    "</chat-history-summary>",
  ].join("\n");
  await session.send({
    type: "session.prompt",
    prompt: {
      clientMessageId: "handoff-1",
      input: {
        type: "message",
        content: [
          {
            type: "text",
            mimeType: "text/plain",
            title: "Chat history",
            text: hugeHistory,
          },
          { type: "text", text: "Continue in the cloud" },
        ],
      },
    },
  });
  await session.turnEnd(1);
  const firstTurn = session.turns[0] as TurnRequest;
  expect(Buffer.byteLength(firstTurn.prompt ?? "")).toBeLessThanOrEqual(1_000);
  expect(firstTurn.prompt).toStartWith("<chat-history-summary>");
  expect(firstTurn.prompt).toContain("[Earlier chat history omitted]");
  expect(firstTurn.prompt).toContain("most recent local answer");
  expect(firstTurn.prompt).toEndWith("\n\nContinue in the cloud");
  expect(firstTurn.message).toBe("Continue in the cloud");
  expect(session.saved().history[0]).toEqual({ role: "user", text: "Continue in the cloud" });
  const lastMetrics = session.events.findLast((event) => event.type === "session.metrics");
  expect(lastMetrics).toMatchObject({
    metrics: expect.arrayContaining([
      { label: "Cloud session", value: "https://cloud.example/c1" },
      { label: "Branch", value: "cloud/feat-1" },
    ]),
  });
});

test("retrying a failed account move carries the transcript until a new conversation is confirmed", async () => {
  const session = await open([
    begin("c1", "fix/one"),
    () => ({ kind: "failed", message: "network down" }),
    begin("c2"),
    () => done,
  ]);
  await session.prompt("first");
  expect(await session.turnEnd(1)).toMatchObject({ state: "completed" });
  expect(await session.account("two")).toMatchObject({ type: "request.completed" });

  await session.prompt("second");
  expect(await session.turnEnd(2)).toMatchObject({ state: "failed" });
  expect(session.turns[1]?.prompt).toContain("[user] first\n[agent] done by c1");
  expect(session.saved().conversation).toBeNull();
  expect(session.saved().handoffFrom).toMatchObject({
    conversation: { id: "c1", branch: "fix/one" },
  });

  // Close and reopen to confirm handoffFrom survives a restart before retry.
  await session.connection.close();
  const reopened = await open([begin("c2"), () => done], session.persistence);
  await reopened.prompt("retry");
  expect(await reopened.turnEnd(1)).toMatchObject({ state: "completed" });
  const retried = reopened.turns[0] as TurnRequest;
  expect(retried.conversation).toBeNull();
  expect(retried.prompt).toContain("[user] first\n[agent] done by c1");
  expect(retried.prompt).toContain("`fix/one`");
  expect(retried.prompt).toEndWith("\nretry");
  expect(reopened.saved().conversation).toMatchObject({ id: "c2" });
  expect(reopened.saved().handoffFrom).toBeNull();

  // Subsequent messages on the confirmed conversation do not repeat the handoff.
  await reopened.prompt("third");
  expect(await reopened.turnEnd(2)).toMatchObject({ state: "completed" });
  expect(reopened.turns[1]?.prompt).toBe("third");
});

test("multi-hop failover across three accounts keeps the transcript on every attempt before confirmation", async () => {
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      version: 1,
      defaults: { grok: "one" },
      accounts: ["one", "two", "three"].map((id) => ({
        id,
        label: id.toUpperCase(),
        family: "grok",
        auth: "subscription",
        home: `/homes/${id}`,
        signedIn: true,
        disabled: false,
      })),
    }),
  );
  const session = await open([
    begin("c1", "fix/multi"),
    (turn) => {
      reply(turn, "half way on one");
      return { kind: "limited", message: "You've hit your usage limit.", resetsAt: Date.now() + 3_600_000 };
    },
    () => ({ kind: "limited", message: "You've hit your usage limit.", resetsAt: Date.now() + 3_600_000 }),
    begin("c3"),
    () => done,
  ]);
  await session.prompt("first");
  expect(await session.turnEnd(1)).toMatchObject({ state: "completed" });

  await session.prompt("second");
  expect(await session.turnEnd(2)).toMatchObject({ state: "completed" });
  expect(session.turns.map((turn) => turn.launch.env.GROK_HOME)).toEqual([
    "/homes/one",
    "/homes/one",
    "/homes/two",
    "/homes/three",
  ]);
  for (const attempt of [session.turns[2], session.turns[3]]) {
    expect(attempt?.conversation).toBeNull();
    expect(attempt?.prompt).toContain("[user] first\n[agent] done by c1");
    expect(attempt?.prompt).toContain("[agent] half way on one");
    expect(attempt?.prompt).toContain("`fix/multi`");
    expect(attempt?.prompt).toEndWith("\nsecond");
  }
  expect(session.saved()).toMatchObject({
    accountId: "three",
    conversation: { id: "c3" },
    handoffFrom: null,
  });

  await session.prompt("third");
  expect(await session.turnEnd(3)).toMatchObject({ state: "completed" });
  expect(session.turns[4]?.prompt).toBe("third");
});
