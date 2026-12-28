import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts, AUTO, accountLaunch, NoAccountError } from "../server/accounts";

const NOW = Date.parse("2026-12-28T10:00:00Z");
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "paseo-cloud-"));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const accounts = () =>
  new Accounts(
    () => directory,
    () => NOW,
  );

async function registry(entries: object[], usage: object = {}, defaults: object = {}): Promise<void> {
  const filled = entries.map((entry, index) => ({
    id: `a${index}`,
    label: `A${index}`,
    family: "claude",
    auth: "subscription",
    home: `/homes/a${index}`,
    signedIn: true,
    disabled: false,
    ...entry,
  }));
  await writeFile(join(directory, "state.json"), JSON.stringify({ version: 1, accounts: filled, defaults }));
  await writeFile(join(directory, "usage.json"), JSON.stringify(usage));
}

test("without the subscriptions plugin, and with an unknown registry version, the CLI's login is used", async () => {
  expect((await accounts().pick("codex", AUTO, null)).id).toBe("cli");
  await writeFile(join(directory, "state.json"), JSON.stringify({ version: 2, accounts: [] }));
  expect((await accounts().pick("codex", AUTO, null)).home).toBeNull();
});

test("auto skips accounts that can't run and says why when none can", async () => {
  await registry(
    [
      { disabled: true },
      { signedIn: false },
      { limitedUntil: "2026-12-28T12:00:00Z" },
      { quotaCeilings: { five_hour: 65 } },
      { auth: "api_key" },
      { family: "codex" },
    ],
    { a3: { windows: [{ id: "five_hour", usedPercent: 70, resetsAt: "2026-12-28T11:00:00Z" }] } },
  );
  const error = await accounts()
    .pick("claude", AUTO, null)
    .catch((reason) => reason);
  expect(error).toBeInstanceOf(NoAccountError);
  expect(error.message).toContain("A0 is disabled; A1 is signed out; A2 is limited until");
  expect(error.message).toContain("A3 has reached its quota ceiling");
  expect(error.message).not.toContain("A4");
});

test("auto prefers priority, then the default, then the least used, and stays where it is", async () => {
  await registry(
    [{}, {}, { priority: 2 }, { priority: 1, limitedUntil: "2026-12-28T09:00:00Z" }],
    { a0: { windows: [{ id: "five_hour", usedPercent: 10 }] }, a1: { windows: [{ id: "five_hour", usedPercent: 5 }] } },
    { claude: "a0" },
  );
  const store = accounts();
  expect((await store.pick("claude", AUTO, null)).id).toBe("a3");
  expect((await store.pick("claude", AUTO, "a1")).id).toBe("a1");
  const [a0, , a2, a3] = await store.list("claude");
  for (const account of [a2, a3]) store.limited("claude", account!, NOW + 60_000);
  expect((await store.pick("claude", AUTO, null)).id).toBe("a0");
  store.limited("claude", a0!, null);
  expect((await store.pick("claude", AUTO, null)).id).toBe("a1");
});

test("a model limit only blocks its models", async () => {
  await registry([{ family: "antigravity", modelLimits: { "claude/gpt": { until: "2026-12-29T00:00:00Z" } } }]);
  expect((await accounts().pick("antigravity", AUTO, null, "gemini-4-neon-low")).id).toBe("a0");
  expect(accounts().pick("antigravity", AUTO, null, "claude-opus-5-5-low")).rejects.toThrow("limited for this model");
});

test("an added account's environment replaces other sign-ins and nothing else", () => {
  const base = {
    command: "claude",
    args: [],
    env: {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "k",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CONFIG_DIR: "/other",
    },
  };
  const account = { id: "a", label: "A", blocked: null, isDefault: false, priority: 10, usedPercent: 0 };
  expect(accountLaunch("claude", base, {}, { ...account, home: "/homes/a" }).env).toEqual({
    PATH: "/bin",
    CLAUDE_CONFIG_DIR: "/homes/a",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "/homes/a",
  });
  // The CLI's own login may be an API key.
  expect(accountLaunch("claude", base, { EXTRA: "1" }, { ...account, home: null }).env).toEqual({
    PATH: "/bin",
    ANTHROPIC_API_KEY: "k",
    CLAUDE_CONFIG_DIR: "/other",
    EXTRA: "1",
  });
});
