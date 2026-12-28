import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

type Json = Record<string, unknown>;
type JsonValue = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

export function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The first of `keys` that holds text. */
export function pick(value: Json, ...keys: string[]): string {
  for (const key of keys) if (typeof value[key] === "string" && value[key]) return value[key];
  return "";
}

/** Text of a content value: a string, or blocks that have text. */
export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((block) => text(record(block).text) || text(record(record(block).content).text))
    .filter(Boolean)
    .join("\n");
}

/** A tool call's row. The vendors' tools differ in name and spelling but do the same few things. */
export function toolDetail(name: string, input: Json, output: string | undefined): ProviderToolCallDetail {
  const path = pick(input, "file_path", "filePath", "path", "target_file", "target_directory", "notebook_path");
  switch (name.toLowerCase()) {
    case "bash":
    case "run_terminal_command":
    case "run_command":
    case "command_execution":
      return {
        type: "shell",
        command: pick(input, "command", "CommandLine"),
        ...(output === undefined ? {} : { output }),
      };
    case "read":
    case "read_file":
      return { type: "read", filePath: path, ...(output === undefined ? {} : { content: output }) };
    case "write":
      return { type: "write", filePath: path, content: pick(input, "content", "contents") };
    case "edit":
    case "search_replace":
      return {
        type: "edit",
        filePath: path,
        oldString: pick(input, "old_string", "old_str"),
        newString: pick(input, "new_string", "new_str"),
      };
    case "grep":
    case "glob":
    case "list_dir":
      return {
        type: "search",
        query: pick(input, "pattern", "query", "glob_pattern") || path,
        toolName: name.toLowerCase() === "grep" ? "grep" : "glob",
        ...(output === undefined ? {} : { content: output }),
      };
    case "websearch":
    case "web_search":
      return {
        type: "search",
        query: pick(input, "query", "search_term"),
        toolName: "web_search",
        ...(output === undefined ? {} : { content: output }),
      };
    case "webfetch":
    case "web_fetch":
      return { type: "fetch", url: pick(input, "url"), ...(output === undefined ? {} : { result: output }) };
    case "task":
    case "agent":
    case "spawn_subagent":
      return { type: "sub_agent", description: pick(input, "description", "prompt"), log: output ?? "" };
    default:
      return { type: "unknown", input: input as JsonValue, output: (output ?? null) as JsonValue };
  }
}

export type ToolStatus = "running" | "completed" | "failed" | "canceled";

export function toolItem(
  id: string,
  name: string,
  detail: ProviderToolCallDetail,
  status: ToolStatus,
  error?: string,
): ProviderTimelineItem {
  const row = { type: "tool_call" as const, id, callId: id, name, detail };
  return status === "failed" ? { ...row, status, error: error || "The tool failed." } : { ...row, status, error: null };
}

/** The to-do list of a planning tool, or null for any other input. */
export function todoItem(id: string, entries: unknown): ProviderTimelineItem | null {
  if (!Array.isArray(entries)) return null;
  const items = entries.flatMap((entry) => {
    const row = record(entry);
    const label = pick(row, "content", "text", "step");
    if (!label) return [];
    const status = row.status === "completed" || row.completed === true ? "completed" : row.status;
    return [
      {
        text: label,
        completed: status === "completed",
        status:
          status === "completed" || status === "in_progress" ? (status as "completed" | "in_progress") : "pending",
      } as const,
    ];
  });
  return { type: "todo", id, items };
}
