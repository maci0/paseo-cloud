import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { paseoHome } from "./paths";
import type { Family, Launch } from "./types";

/**
 * The accounts of the paseo-subscriptions plugin, read from its registry. Paseo gives plugins no way
 * to call each other, so this file is the only source. It is never written, and only the fields
 * below are read. Credentials stay in each account's home, where the vendor's CLI reads them.
 */
const StoredAccount = z.object({
  id: z.string().min(1),
  family: z.string(),
  label: z.string().min(1),
  auth: z.string().nullish(),
  home: z.string().nullish(),
  signedIn: z.boolean().nullish(),
  disabled: z.boolean().nullish(),
  limitedUntil: z.string().nullish(),
  limitKind: z.string().nullish(),
  modelLimits: z.record(z.string(), z.object({ until: z.string().nullish() })).nullish(),
  priority: z.number().nullish(),
  quotaCeilings: z.record(z.string(), z.number()).nullish(),
});
const Registry = z.object({
  version: z.literal(1),
  accounts: z.array(z.unknown()),
  defaults: z.record(z.string(), z.string().nullish()).nullish(),
});
const Usage = z.record(
  z.string(),
  z
    .object({
      windows: z.array(z.object({ id: z.string(), usedPercent: z.number(), resetsAt: z.string().nullish() })),
    })
    .nullable()
    .catch(null),
);

type Stored = z.infer<typeof StoredAccount>;

export interface Account {
  id: string;
  label: string;
  /** Null is the CLI's own login. */
  home: string | null;
  /** Why it can't be used now, in words that follow its name. */
  blocked: string | null;
  isDefault: boolean;
  priority: number;
  usedPercent: number;
}

export const AUTO = "auto";

/** The CLI's own login, for a machine without paseo-subscriptions. */
const CLI_LOGIN: Account = {
  id: "cli",
  label: "CLI login",
  home: null,
  blocked: null,
  isDefault: true,
  priority: 10,
  usedPercent: 0,
};

/** How long an account that gave no reset time is left alone. */
const UNKNOWN_LIMIT_MS = 60 * 60_000;

export class NoAccountError extends Error {}

export class Accounts {
  /** Limits met in the cloud, which paseo-subscriptions doesn't see. */
  private readonly limits = new Map<string, number>();

  constructor(
    private readonly directory: () => string = () => join(paseoHome(), "paseo-subscriptions", "data"),
    private readonly now: () => number = Date.now,
  ) {}

  /** Every account of a family that can sign in to a cloud, usable or not. */
  async list(family: Family, model?: string): Promise<Account[]> {
    const registry = Registry.safeParse(await readJson(join(this.directory(), "state.json")));
    if (!registry.success) return [this.withLimit(CLI_LOGIN, `cli:${family}`)];
    const usage = Usage.safeParse(await readJson(join(this.directory(), "usage.json")));
    const accounts = registry.data.accounts.flatMap((entry) => {
      const parsed = StoredAccount.safeParse(entry);
      if (!parsed.success || parsed.data.family !== family) return [];
      // API keys, Bedrock and gateways have no vendor cloud behind them.
      if (parsed.data.auth && parsed.data.auth !== "subscription") return [];
      return [parsed.data];
    });
    if (accounts.length === 0) return [this.withLimit(CLI_LOGIN, `cli:${family}`)];
    const listed = accounts.map((account) => {
      const windows = (usage.success ? usage.data[account.id]?.windows : undefined) ?? [];
      const live = windows.map((window) => ({
        ...window,
        usedPercent: window.resetsAt && Date.parse(window.resetsAt) <= this.now() ? 0 : window.usedPercent,
      }));
      return this.withLimit(
        {
          id: account.id,
          label: account.label,
          home: account.home ?? null,
          blocked: this.blocked(account, live, model),
          isDefault: registry.data.defaults?.[family] === account.id,
          priority: account.priority ?? 10,
          usedPercent: Math.max(0, ...live.map((window) => window.usedPercent)),
        },
        account.id,
      );
    });
    return family === "antigravity" ? Promise.all(listed.map(withSetup)) : listed;
  }

  /**
   * The account to run on. `wanted` names one, or is `AUTO`. Auto stays on `current` while it can be
   * used, because every move starts a new cloud conversation.
   */
  async pick(family: Family, wanted: string, current: string | null, model?: string): Promise<Account> {
    const accounts = await this.list(family, model);
    if (wanted !== AUTO) {
      const account = accounts.find((candidate) => candidate.id === wanted);
      if (!account) throw new NoAccountError("The chosen account no longer exists. Pick another one.");
      if (account.blocked) throw new NoAccountError(`${account.label} ${account.blocked}. Pick another account.`);
      return account;
    }
    const usable = accounts.filter((account) => !account.blocked);
    const chosen = usable.find((account) => account.id === current) ?? usable.sort(byPreference)[0];
    if (!chosen) {
      const reasons = accounts.map((account) => `${account.label} ${account.blocked}`).join("; ");
      throw new NoAccountError(`No account can run this agent: ${reasons}.`);
    }
    return chosen;
  }

  limited(family: Family, account: Account, resetsAt: number | null): void {
    const key = account.id === CLI_LOGIN.id ? `cli:${family}` : account.id;
    this.limits.set(key, resetsAt && resetsAt > this.now() ? resetsAt : this.now() + UNKNOWN_LIMIT_MS);
  }

  private withLimit(account: Account, key: string): Account {
    const until = this.limits.get(key);
    if (until === undefined) return account;
    if (until <= this.now()) {
      this.limits.delete(key);
      return account;
    }
    return { ...account, blocked: account.blocked ?? `is limited until ${clock(until)}` };
  }

  private blocked(account: Stored, windows: Array<{ id: string; usedPercent: number }>, model?: string): string | null {
    if (account.disabled) return "is disabled";
    if (account.signedIn === false) return "is signed out";
    const until = account.limitedUntil ? Date.parse(account.limitedUntil) : Number.NaN;
    if (until > this.now()) return `is limited until ${clock(until)}`;
    if (account.limitKind && Number.isNaN(until)) return "is limited";
    for (const [scope, limit] of Object.entries(account.modelLimits ?? {})) {
      const resets = limit.until ? Date.parse(limit.until) : Number.NaN;
      if (model && resets > this.now() && scope.split("/").some((name) => model.toLowerCase().includes(name))) {
        return `is limited for this model until ${clock(resets)}`;
      }
    }
    const full = windows.find((window) => {
      const ceiling = account.quotaCeilings?.[window.id];
      return ceiling !== undefined && window.usedPercent >= ceiling;
    });
    if (full) return "has reached its quota ceiling";
    return null;
  }
}

function byPreference(a: Account, b: Account): number {
  return a.priority - b.priority || Number(b.isDefault) - Number(a.isDefault) || a.usedPercent - b.usedPercent;
}

export function clock(time: number): string {
  const at = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === new Date().toDateString()
    ? hours
    : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${hours}`;
}

/**
 * Antigravity's terminal interface opens with a setup that asks for consent. Only its owner can answer
 * that, so an account that hasn't been through it is left out.
 */
async function withSetup(account: Account): Promise<Account> {
  if (account.blocked || account.home === null) return account;
  const cache = join(account.home, ".gemini", "antigravity-cli", "cache", "onboarding.json");
  const state = z.object({ onboardingComplete: z.literal(false) }).safeParse(await readJson(cache));
  if (!state.success) return account;
  const command = `HOME='${account.home}' SSH_CONNECTION=paseo agy`;
  return { ...account, blocked: `needs Antigravity's first-run setup (run once in a terminal: ${command})` };
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    // Missing, unreadable or half-written: the caller falls back to the CLI's own login.
    return null;
  }
}

/** Keys that would sign the CLI in as someone else, or send it to another endpoint. */
const OVERRIDES: Record<Family, readonly string[]> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_USE_MANTLE",
  ],
  codex: ["CODEX_ACCESS_TOKEN", "CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  grok: [
    "GROK_AUTH",
    "XAI_API_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_DEPLOYMENT_KEY",
    "GROK_AUTH_PROVIDER_COMMAND",
    "GROK_AUTH_PROVIDER_ACCESS_TOKEN",
    "GROK_OIDC_ISSUER",
    "GROK_OIDC_CLIENT_ID",
    "GROK_OIDC_AUDIENCE",
    "GROK_OIDC_SCOPES",
    "GROK_CLI_CHAT_PROXY_BASE_URL",
    "CURSOR_API_KEY",
    "CURSOR_AUTH_TOKEN",
    "CURSOR_CONFIG_DIR",
  ],
  antigravity: [
    "GEMINI_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "AGY_ADC_AUTH",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
    "AGY_LLM_GATEWAY_MODELS",
    "AGY_LLM_GATEWAY_HEADERS",
  ],
};

/** Set by a Claude Code session on its children. A CLI started with them acts as that session's child. */
const NESTED = /^(?:CLAUDECODE|CLAUDE_CODE_(?:ENTRYPOINT|SESSION_ID|CHILD_SESSION|SSE_PORT|EXECPATH))$/;

/** The environment that signs a family's CLI in as `account`, as paseo-subscriptions does it. */
export function accountLaunch(
  family: Family,
  base: Launch,
  extra: Readonly<Record<string, string>>,
  account: Account,
): Launch {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...base.env, ...extra })) if (!NESTED.test(key)) env[key] = value;
  if (account.home === null) return { ...base, env };
  for (const key of OVERRIDES[family]) delete env[key];
  const home = account.home;
  if (family === "claude") {
    env.CLAUDE_CONFIG_DIR = home;
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = home;
  } else if (family === "codex") {
    env.CODEX_SQLITE_HOME ||= resolve(env.CODEX_HOME || join(homedir(), ".codex"));
    env.CODEX_HOME = home;
  } else if (family === "grok") {
    env.GROK_HOME = home;
    env.GROK_AUTH_PATH = join(home, "auth.json");
  } else {
    env.HOME = home;
    // Makes the CLI keep its login in a file under HOME instead of the shared keychain.
    env.SSH_CONNECTION = "paseo";
  }
  return { ...base, env };
}
