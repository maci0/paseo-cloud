import type { ProviderModel, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";

export type Family = "claude" | "codex" | "grok" | "antigravity";

/** The CLI to start, with the complete environment of the account it runs as. */
export interface Launch {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export interface Conversation {
  id: string;
  url?: string;
  /** The branch the cloud agent pushed, when its CLI reports one. */
  branch?: string;
  /** The last thing read from the cloud, in the backend's own terms. */
  cursor?: string;
}

export interface Image {
  data: string;
  mimeType: string;
}

export interface Question {
  title: string;
  description?: string;
  allow: string;
  deny: string;
}

export interface TurnRequest {
  launch: Launch;
  cwd: string;
  /** The same when a turn is followed later: prefixes the IDs of rows whose vendor gives none. */
  turnKey: string;
  model?: string;
  effort?: string;
  environment?: string;
  /** Null starts a cloud conversation. */
  conversation: Conversation | null;
  /** Null follows a turn that is already running in the cloud. */
  prompt: string | null;
  /** The user's message, which the prompt ends with. Known when following a turn too. */
  message: string;
  images: readonly Image[];
  /** Aborted with `STOP` to stop the cloud turn, with `DETACH` to stop watching it. */
  signal: AbortSignal;
  emit(item: ProviderTimelineItem): void;
  update(conversation: Conversation): void;
  ask(question: Question): Promise<boolean>;
}

export const STOP = "stop";
export const DETACH = "detach";

export type TurnResult =
  | { kind: "completed"; notice?: string }
  | { kind: "canceled"; notice?: string }
  | { kind: "limited"; message: string; resetsAt: number | null }
  | { kind: "failed"; message: string };

export interface Backend {
  family: Family;
  id: string;
  label: string;
  description: string;
  icon: string;
  command: string;
  docsUrl: string;
  /** What the CLI can't take: said before a turn starts, so nothing is dropped silently. */
  images: "always" | "follow-up" | "never";
  /** The CLI can change the model of a conversation that exists. */
  switchesModel: boolean;
  /** What the CLI shows of a turn it didn't start: all of it again, only the rest, or nothing. */
  attaches: "again" | "rest" | "never";
  /** Maximum UTF-8 bytes accepted for a single prompt argument, when the CLI takes it on argv. */
  maxPromptBytes?: number;
  models(launch: Launch): Promise<ProviderModel[]>;
  run(turn: TurnRequest): Promise<TurnResult>;
}
