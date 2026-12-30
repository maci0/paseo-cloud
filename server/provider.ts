import {
  negotiateProviderCapabilities,
  type ProviderConfigChanges,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderModel,
  type ProviderPermissionResponse,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderTimelineItem,
  requireProviderCapabilities,
} from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Account, type Accounts, AUTO, accountLaunch, NoAccountError } from "./accounts";
import { describeLimit } from "./limits";
import { assertArgument } from "./process";
import { readPrompt } from "./prompt";
import { type CloudRecord, Records } from "./records";
import { entryOf, handoffPrompt, trim } from "./transcript";
import {
  type Backend,
  type Conversation,
  DETACH,
  type Image,
  type Launch,
  type Question,
  STOP,
  type TurnResult,
} from "./types";

const PERSISTENCE_VERSION = 1;
/** For clients that don't show the Account control. */
const ACCOUNT_COMMAND = {
  name: "account",
  description: "List the accounts, or continue on another one",
  argumentHint: "[name or auto]",
};
const Persisted = z.object({ key: z.uuid() });
const CATALOG_TTL_MS = 10 * 60_000;

interface Options {
  account: string;
  environment?: string;
}

interface Turn {
  id: string;
  /** It ran in the cloud while Paseo was away, and no message of this session started it. */
  followed: boolean;
  abort: AbortController;
  done: Promise<void>;
}

interface Session {
  id: string;
  config: ProviderSessionConfig;
  options: Options;
  /** Names the record in `Records`. */
  key: string;
  saved: CloudRecord;
  models: readonly ProviderModel[];
  accounts: readonly Account[];
  turn: Turn | null;
  questions: Map<string, (allowed: boolean) => void>;
}

export function createCloudProvider(
  backend: Backend,
  accounts: Accounts,
  records = new Records(),
): ProviderRegistration {
  const models = new ModelCache(backend);
  return {
    id: backend.id,
    label: backend.label,
    description: backend.description,
    icon: backend.icon,
    command: [backend.command],
    docsUrl: backend.docsUrl,
    catalogRefresh: "on_demand",
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const offered = [
        "prompt.message",
        "prompt.command",
        "session.configure",
        "session.metrics",
        "session.persistence",
        "permission",
        ...(backend.images === "never" ? [] : (["prompt.image"] as const)),
      ] as const;
      const launch: Launch = request.launch ?? {
        command: backend.command,
        args: [],
        env: Object.fromEntries(
          Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
        ),
      };
      return new CloudConnection(
        backend,
        accounts,
        records,
        models,
        launch,
        negotiateProviderCapabilities(request.capabilities, offered),
      );
    },
  };
}

/** Listing models starts a CLI, and the list hardly ever changes. */
class ModelCache {
  private readonly entries = new Map<string, { at: number; models: Promise<ProviderModel[]> }>();

  constructor(private readonly backend: Backend) {}

  read(account: Account, launch: Launch): Promise<ProviderModel[]> {
    const known = this.entries.get(account.id);
    if (known && Date.now() - known.at < CATALOG_TTL_MS) return known.models;
    const models = this.backend.models(launch);
    this.entries.set(account.id, { at: Date.now(), models });
    models.then(
      (found) => found.length === 0 && this.entries.delete(account.id),
      () => this.entries.delete(account.id),
    );
    return models;
  }
}

class CloudConnection implements ProviderConnection {
  readonly version = 1;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly sessions = new Map<string, Session>();
  private closing = false;
  private closed = false;

  constructor(
    private readonly backend: Backend,
    private readonly accounts: Accounts,
    private readonly records: Records,
    private readonly models: ModelCache,
    private readonly launch: Launch,
    readonly capabilities: readonly string[],
  ) {}

  async send(input: ProviderInput): Promise<void> {
    if (this.closing) throw new Error("Provider connection is closed");
    requireProviderCapabilities(this.capabilities, input);
    if (input.type === "session.open") {
      if (this.sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
    } else if ("sessionId" in input && !this.sessions.has(input.sessionId)) {
      throw new Error(`Unknown session: ${input.sessionId}`);
    }
    queueMicrotask(() => {
      if (!this.closing) void this.dispatch(input);
    });
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    // Listeners stay until every turn has saved where to pick it up.
    await Promise.all([...this.sessions.values()].map((session) => detach(session)));
    this.closed = true;
    this.sessions.clear();
    this.listeners.clear();
  }

  private emit(event: ProviderEvent): void {
    if (this.closed) return;
    for (const listener of this.listeners) listener(event);
  }

  private async dispatch(input: ProviderInput): Promise<void> {
    try {
      await this.handle(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The request failed.";
      if ("requestId" in input) this.emit({ type: "request.failed", requestId: input.requestId, error: { message } });
      else console.error(`[${this.backend.id}] ${input.type} failed: ${message}`);
    }
  }

  private async handle(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog": {
        const models = await this.catalog(AUTO, {});
        this.emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: { models, modes: [], defaultModel: models.find((model) => model.isDefault)?.id },
        });
        return;
      }
      case "session.open":
        return this.open(input);
      case "session.prompt":
        return this.prompt(this.session(input.sessionId), input.prompt);
      case "session.interrupt": {
        const turn = this.session(input.sessionId).turn;
        turn?.abort.abort(STOP);
        await turn?.done;
        this.emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.permission":
        this.answer(this.session(input.sessionId), input.permissionId, input.response);
        return;
      case "session.configure":
        await this.configure(this.session(input.sessionId), input.changes);
        this.emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.close": {
        const session = this.session(input.sessionId);
        await detach(session);
        this.sessions.delete(session.id);
        this.emit({ type: "request.completed", requestId: input.requestId });
        this.emit({ type: "session.closed", sessionId: session.id });
        return;
      }
      default:
        throw new Error(`${input.type} is not supported`);
    }
  }

  private session(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown session: ${id}`);
    return session;
  }

  /** The models of the account a session would run on, or of the CLI's login when none can run. */
  private async catalog(wanted: string, env: Readonly<Record<string, string>>): Promise<ProviderModel[]> {
    let account: Account;
    try {
      account = await this.accounts.pick(this.backend.family, wanted, null);
    } catch (error) {
      if (!(error instanceof NoAccountError)) throw error;
      const known = await this.accounts.list(this.backend.family);
      account = known.find((candidate) => candidate.home === null) ?? (known[0] as Account);
    }
    return this.models.read(account, accountLaunch(this.backend.family, this.launch, env, account));
  }

  private async open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    const known = readKey(input.persistence);
    const saved = known ? this.records.read(known) : null;
    const given = input.config.providerOptions ?? input.config.settings;
    const session: Session = {
      id: input.sessionId,
      config: input.config,
      options: {
        account: typeof given.account === "string" ? given.account : AUTO,
        ...(typeof given.environment === "string" && given.environment ? { environment: given.environment } : {}),
      },
      key: known ?? randomUUID(),
      saved: saved ?? { conversation: null, accountId: null, turn: null, history: [], handoffFrom: null },
      models: [],
      accounts: [],
      turn: null,
      questions: new Map(),
    };
    this.sessions.set(session.id, session);
    try {
      session.accounts = await this.accounts.list(this.backend.family, session.config.model);
      session.models = await this.catalog(session.options.account, input.config.env);
      if (!known) {
        // Confirm a usable account before admitting a new cloud session or provider switch.
        await this.accounts.pick(this.backend.family, session.options.account, null, session.config.model);
        this.records.write(session.key, session.saved);
      }
    } catch (error) {
      this.sessions.delete(session.id);
      throw error;
    }
    if (this.closing || !this.sessions.has(session.id)) return;
    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: session.id,
      capabilities: this.capabilities,
      restoration: "core",
      persistence: { version: PERSISTENCE_VERSION, data: { key: session.key } },
      title: input.config.title,
      cwd: input.config.cwd,
    });
    this.emit({ type: "session.config", sessionId: session.id, config: this.configState(session) });
    if (this.capabilities.includes("prompt.command")) {
      this.emit({ type: "session.commands", sessionId: session.id, commands: [ACCOUNT_COMMAND] });
    }
    if (input.history === "replay") this.replay(session);
    this.publishMetrics(session);
    this.emit({ type: "session.ready", requestId: input.requestId, sessionId: session.id });
    if (known && !saved) {
      this.note(
        session,
        "warning",
        "The record of this agent's cloud session is gone. The next message starts a new one.",
      );
    }
    if (session.saved.turn) this.reattach(session);
  }

  private replay(session: Session): void {
    for (const [index, entry] of session.saved.history.entries()) {
      const id = `history:${index}`;
      if (entry.role === "tool") continue;
      const type = entry.role === "user" ? "user_message" : "assistant_message";
      this.emit({ type: "timeline.item", sessionId: session.id, item: { type, id, text: entry.text } });
    }
  }

  /** The cloud kept working while Paseo was away. */
  private reattach(session: Session): void {
    if (!session.saved.conversation) {
      this.save(session, { turn: null });
      this.note(
        session,
        "warning",
        `Paseo stopped before ${this.backend.label} confirmed the start. The agent may be running there without Paseo.`,
      );
      return;
    }
    if (this.backend.attaches !== "never") {
      this.start(session, null);
      return;
    }
    this.save(session, { turn: null });
    this.note(
      session,
      "info",
      `${this.backend.label} may have finished the last turn while Paseo was away. Send a message to ask for its result.`,
    );
  }

  private async prompt(
    session: Session,
    prompt: Extract<ProviderInput, { type: "session.prompt" }>["prompt"],
  ): Promise<void> {
    const refuse = (message: string) => {
      this.emit({
        type: "session.prompt_result",
        sessionId: session.id,
        clientMessageId: prompt.clientMessageId,
        result: { type: "failed", error: { message } },
      });
    };
    if (prompt.input.type === "command" && prompt.input.name === ACCOUNT_COMMAND.name) {
      try {
        this.note(session, "info", await this.accountCommand(session, prompt.input.arguments.trim()));
      } catch (error) {
        return refuse(error instanceof Error ? error.message : "The account can't be changed.");
      }
      this.emit({
        type: "session.prompt_result",
        sessionId: session.id,
        clientMessageId: prompt.clientMessageId,
        result: { type: "completed" },
      });
      return;
    }
    if (session.turn?.followed) {
      // Paseo opens a closed agent with the user's message. Show what it missed before it starts.
      session.turn.abort.abort(STOP);
      await session.turn.done;
    }
    if (session.turn) {
      refuse("The cloud agent is still working. Stop it first, or wait for it.");
      return;
    }
    let message: ReturnType<typeof readPrompt>;
    try {
      message = readPrompt(prompt.input, this.backend.maxPromptBytes);
      if (this.backend.maxPromptBytes !== undefined) assertArgument(message.sent);
    } catch (error) {
      refuse(error instanceof Error ? error.message : "The message can't be read.");
      return;
    }
    if (message.images.length > 0 && this.backend.images !== "always" && !session.saved.conversation) {
      refuse(`${this.backend.label} takes images only after the first message. Start with text.`);
      return;
    }
    if (!message.sent.trim()) {
      refuse("Write a message first.");
      return;
    }
    this.start(session, { ...message, clientMessageId: prompt.clientMessageId });
  }

  /** What `/account` says. Throws when the named account can't be used. */
  private async accountCommand(session: Session, wanted: string): Promise<string> {
    const accounts = await this.accounts.list(this.backend.family, session.config.model);
    if (!wanted) {
      const current = accounts.find((account) => account.id === session.saved.accountId);
      return [
        `Account: ${session.options.account === AUTO ? "auto" : "picked"}${current ? `, now on ${current.label}` : ""}.`,
        ...accounts.map((account) => `- ${account.label} (${account.id}): ${account.blocked ?? "ready"}`),
      ].join("\n");
    }
    const id = wanted.toLowerCase() === AUTO ? AUTO : findAccount(accounts, wanted).id;
    await this.configure(session, { providerOptions: { account: id } });
    if (id === AUTO) return "The account is picked automatically again.";
    const label = accounts.find((account) => account.id === id)?.label;
    return id === session.saved.accountId || !session.saved.conversation
      ? `This agent stays on ${label}.`
      : `Your next message continues on ${label}, in a new cloud session.`;
  }

  private start(
    session: Session,
    message: { shown: string; sent: string; images: Image[]; clientMessageId: string } | null,
  ): void {
    const id = randomUUID();
    const abort = new AbortController();
    let done: () => void = () => {};
    const turn: Turn = {
      id,
      followed: message === null,
      abort,
      done: new Promise((resolve) => {
        done = resolve;
      }),
    };
    session.turn = turn;
    if (message) {
      this.emit({
        type: "session.prompt_result",
        sessionId: session.id,
        clientMessageId: message.clientMessageId,
        result: { type: "turn", turnId: id },
      });
    }
    this.emit({ type: "session.turn", sessionId: session.id, turnId: id, state: "started" });
    if (message) {
      this.item(session, {
        type: "user_message",
        id: message.clientMessageId,
        clientMessageId: message.clientMessageId,
        text: message.shown,
      });
    }
    void this.runTurn(
      session,
      turn,
      message ? message.sent : null,
      message ? message.shown || message.sent : null,
      message?.images ?? [],
    )
      .catch((error): TurnResult => {
        if (!(error instanceof Error)) return { kind: "failed", message: "The cloud turn failed." };
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        return { kind: "failed", message: missing ? `${this.backend.command} is not installed.` : error.message };
      })
      .then((result) => {
        session.turn = null;
        // A detached turn goes on in the cloud, and is picked up when the session opens again.
        if (abort.signal.reason !== DETACH) this.finish(session, id, result);
        done();
      });
  }

  /** Runs one message to its end, on as many accounts as it takes. */
  private async runTurn(
    session: Session,
    turn: Turn,
    message: string | null,
    shown: string | null,
    images: readonly Image[],
  ): Promise<TurnResult> {
    const { family } = this.backend;
    let earlier = session.saved.history;
    const said = shown ?? message ?? earlier.findLast((entry) => entry.role === "user")?.text ?? "";
    if (message !== null) this.save(session, { history: trim([...earlier, { role: "user", text: said }]) });
    let moves = 0;
    while (true) {
      const current = session.saved.accountId;
      // A turn that is already running can only be followed on the account that started it.
      const wanted = message === null && current ? current : session.options.account;
      const known = await this.accounts.list(family, session.config.model);
      const account =
        message === null
          ? (known.find((candidate) => candidate.id === current) ?? (await this.accounts.pick(family, wanted, current)))
          : await this.accounts.pick(family, wanted, current, session.config.model);
      // Nothing was sent yet, and a backend only notices an abort that comes after its start.
      if (message !== null && turn.abort.signal.aborted) return { kind: "canceled" };
      const previous = session.saved.conversation;
      const moved = message !== null && previous !== null && account.id !== current;
      if (moved)
        this.announceMove(session, known.find((candidate) => candidate.id === current)?.label, account.label, previous);
      const handoff =
        moved && previous
          ? { conversation: previous, history: earlier }
          : session.saved.conversation === null
            ? (session.saved.handoffFrom ?? null)
            : null;
      const turnKey = (message === null && session.saved.turn) || `${turn.id}:${moves}`;
      this.save(session, {
        accountId: account.id,
        turn: turnKey,
        ...(moved ? { conversation: null, handoffFrom: handoff } : {}),
      });

      const rows = new Map<string, ProviderTimelineItem>();
      const sent =
        message !== null && handoff ? handoffPrompt(message, handoff.history, handoff.conversation) : message;
      const result = await this.backend.run({
        launch: accountLaunch(family, this.launch, session.config.env, account),
        cwd: session.config.cwd,
        turnKey,
        model: session.config.model,
        effort: session.config.thinkingOption,
        environment: session.options.environment,
        conversation: session.saved.conversation,
        prompt: sent,
        message: said,
        images,
        signal: turn.abort.signal,
        emit: (item) => {
          rows.set(item.id, item);
          this.item(session, item);
        },
        update: (conversation: Conversation) => {
          const prev = session.saved.conversation;
          const changed =
            prev?.id !== conversation.id || prev?.url !== conversation.url || prev?.branch !== conversation.branch;
          this.save(session, {
            conversation,
            ...(session.saved.handoffFrom ? { handoffFrom: null } : {}),
          });
          if (changed) this.publishMetrics(session, account.label);
        },
        ask: (question) => this.ask(session, turn, question),
      });
      this.closeTools(session, rows);
      const comesAgain = turn.abort.signal.reason === DETACH && this.backend.attaches === "again";
      const entries = comesAgain ? [] : [...rows.values()].flatMap((item) => entryOf(item) ?? []);
      if (entries.length > 0) {
        const nextHandoff = session.saved.handoffFrom
          ? { ...session.saved.handoffFrom, history: trim([...session.saved.handoffFrom.history, ...entries]) }
          : undefined;
        this.save(session, {
          history: trim([...session.saved.history, ...entries]),
          ...(nextHandoff ? { handoffFrom: nextHandoff } : {}),
        });
      }
      if (result.kind !== "limited") return result;

      this.accounts.limited(family, account, result.resetsAt);
      const notice = describeLimit(account.label, result.message, result.resetsAt);
      if (message === null || session.options.account !== AUTO) {
        return { kind: "failed", message: `${notice} Pick another account to continue there.` };
      }
      try {
        await this.accounts.pick(family, AUTO, null, session.config.model);
      } catch (error) {
        if (!(error instanceof NoAccountError)) throw error;
        return { kind: "failed", message: `${notice} ${error.message}` };
      }
      this.note(session, "warning", notice);
      // What the limited account did in this turn belongs to the record its successor gets.
      earlier = session.saved.history;
      moves += 1;
    }
  }

  private announceMove(session: Session, from: string | undefined, to: string, previous: Conversation): void {
    const branch = previous.branch ? ` It starts from the branch ${previous.branch}.` : "";
    const link = previous.url ? ` The old session stays at ${previous.url}.` : "";
    this.note(
      session,
      "info",
      `Moved from ${from ?? "a removed account"} to ${to} in a new cloud session.${branch} Changes that weren't pushed stay behind.${link}`,
    );
  }

  private finish(session: Session, turnId: string, result: TurnResult): void {
    this.save(session, { turn: null });
    if ("notice" in result && result.notice) this.note(session, "info", result.notice);
    if (result.kind === "completed" || result.kind === "canceled") {
      this.emit({ type: "session.turn", sessionId: session.id, turnId, state: result.kind });
      return;
    }
    this.emit({
      type: "session.turn",
      sessionId: session.id,
      turnId,
      state: "failed",
      error: { message: result.message },
    });
  }

  /** A row can't stay running after its turn. */
  private closeTools(session: Session, rows: ReadonlyMap<string, ProviderTimelineItem>): void {
    for (const item of rows.values()) {
      if (item.type === "tool_call" && item.status === "running") {
        this.item(session, { ...item, status: "canceled", error: null });
      }
    }
  }

  private ask(session: Session, turn: Turn, question: Question): Promise<boolean> {
    const id = randomUUID();
    const signal = turn.abort.signal;
    return new Promise((resolve) => {
      const settle = (allowed: boolean) => {
        signal.removeEventListener("abort", deny);
        session.questions.delete(id);
        this.emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: id });
        resolve(allowed);
      };
      const deny = () => settle(false);
      if (signal.aborted) return resolve(false);
      signal.addEventListener("abort", deny, { once: true });
      session.questions.set(id, settle);
      this.emit({
        type: "session.permission",
        sessionId: session.id,
        request: {
          id,
          name: this.backend.label,
          kind: "other",
          title: question.title,
          description: question.description,
          actions: [
            { id: "allow", label: question.allow, behavior: "allow", variant: "primary" },
            { id: "deny", label: question.deny, behavior: "deny", variant: "secondary" },
          ],
        },
      });
    });
  }

  private answer(session: Session, id: string, response: ProviderPermissionResponse): void {
    session.questions.get(id)?.(response.behavior === "allow");
  }

  private async configure(session: Session, changes: ProviderConfigChanges): Promise<void> {
    const options = { ...session.options };
    const accounts = await this.accounts.list(this.backend.family, changes.model ?? session.config.model);
    for (const [key, value] of Object.entries(changes.providerOptions ?? changes.settings ?? {})) {
      if (key === "account" && (value === null || typeof value === "string")) {
        const account = accounts.find((candidate) => candidate.id === value);
        if (value !== null && value !== AUTO && !account) throw new Error("That account doesn't exist any more.");
        if (account?.blocked) throw new Error(`${account.label} ${account.blocked}.`);
        options.account = value ?? AUTO;
      } else if (key === "environment" && (value === null || typeof value === "string")) {
        if (value) options.environment = value;
        else delete options.environment;
      } else {
        throw new Error(`Cannot set ${key}.`);
      }
    }
    const fixed = !this.backend.switchesModel && session.saved.conversation !== null;
    const moving = options.account !== AUTO && options.account !== session.saved.accountId;
    if (fixed && !moving && (changes.model !== undefined || changes.thinkingOption !== undefined)) {
      throw new Error(
        `${this.backend.label} keeps the model a cloud session started with. Start a new agent to change it.`,
      );
    }
    if (options.account !== session.options.account)
      session.models = await this.catalog(options.account, session.config.env);
    session.accounts = accounts;
    session.options = options;
    session.config = {
      ...session.config,
      model: changes.model === undefined ? session.config.model : (changes.model ?? undefined),
      thinkingOption:
        changes.thinkingOption === undefined ? session.config.thinkingOption : (changes.thinkingOption ?? undefined),
    };
    this.emit({ type: "session.config", sessionId: session.id, config: this.configState(session) });
  }

  private configState(session: Session): ProviderConfigState {
    const model =
      session.models.find((candidate) => candidate.id === session.config.model) ??
      session.models.find((candidate) => candidate.isDefault);
    const several = session.accounts.length > 1 || session.options.account !== AUTO;
    return {
      model: session.config.model ?? model?.id,
      thinkingOption: session.config.thinkingOption ?? model?.defaultThinkingOptionId,
      models: session.models,
      modes: [],
      thinkingOptions: model?.thinkingOptions ?? [],
      controls: several
        ? [
            {
              type: "select",
              key: "account",
              label: "Account",
              description: "Changing it continues the work in a new cloud session on that account.",
              icon: "CircleUser",
              defaultValue: AUTO,
              choices: [
                { value: AUTO, label: "Auto", description: "The best account, and the next one at a limit" },
                ...session.accounts.map((account) => ({
                  value: account.id,
                  label: account.label,
                  ...(account.blocked ? { description: capitalize(account.blocked) } : {}),
                })),
              ],
            },
          ]
        : [],
      providerOptions: {
        account: session.options.account,
        ...(session.options.environment ? { environment: session.options.environment } : {}),
      },
    };
  }

  private publishMetrics(session: Session, account?: string): void {
    if (!this.capabilities.includes("session.metrics")) return;
    const { conversation, accountId } = session.saved;
    const label = account ?? session.accounts.find((candidate) => candidate.id === accountId)?.label;
    this.emit({
      type: "session.metrics",
      sessionId: session.id,
      metrics: [
        ...(label ? [{ label: "Account", value: label }] : []),
        ...(conversation ? [{ label: "Cloud session", value: conversation.url ?? conversation.id }] : []),
        ...(conversation?.branch ? [{ label: "Branch", value: conversation.branch }] : []),
      ],
    });
  }

  private note(session: Session, level: "info" | "warning", message: string): void {
    this.item(session, { type: "notification", id: randomUUID(), level, message });
  }

  private item(session: Session, item: ProviderTimelineItem): void {
    this.emit({ type: "timeline.item", sessionId: session.id, item });
  }

  private save(session: Session, changes: Partial<CloudRecord>): void {
    session.saved = { ...session.saved, ...changes };
    this.records.write(session.key, session.saved);
  }
}

/** Stop watching a session's turn. The cloud goes on with it. */
async function detach(session: Session): Promise<void> {
  session.turn?.abort.abort(DETACH);
  await session.turn?.done;
}

function readKey(persistence: ProviderPersistence | undefined): string | null {
  if (persistence?.version !== PERSISTENCE_VERSION) return null;
  return Persisted.safeParse(persistence.data).data?.key ?? null;
}

function findAccount(accounts: readonly Account[], wanted: string): Account {
  const name = wanted.toLowerCase();
  const exact = accounts.filter((account) => account.id === wanted || account.label.toLowerCase() === name);
  const similar = exact.length > 0 ? exact : accounts.filter((account) => account.label.toLowerCase().includes(name));
  const usable = similar.filter((account) => !account.blocked);
  const [found, ...others] = usable.length > 0 ? usable : similar;
  if (!found) throw new Error(`No account is called ${wanted}. /account lists them.`);
  if (others.length > 0) throw new Error(`Several accounts match ${wanted}. Use an ID from /account.`);
  return found;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
