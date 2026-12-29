import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { Image } from "./types";

const HISTORY_OPEN = "<chat-history-summary>";
const HISTORY_CLOSE = "</chat-history-summary>";
const OMITTED = "[Earlier chat history omitted]\n";

/** A Paseo message as the text and images a cloud CLI can take. */
export function readPrompt(
  input: ProviderPrompt["input"],
  maxBytes?: number,
): { shown: string; sent: string; images: Image[] } {
  if (input.type === "command") {
    const command = `/${input.name}${input.arguments ? ` ${input.arguments}` : ""}`;
    return { shown: command, sent: command, images: [] };
  }
  const shown: string[] = [];
  const handoff: string[] = [];
  const attached: string[] = [];
  const images: Image[] = [];
  for (const part of input.content) {
    switch (part.type) {
      case "text":
        if ("mimeType" in part) {
          const isHistory =
            ("contextKind" in part && (part as { contextKind?: unknown }).contextKind === "chat_history") ||
            part.text.trimStart().startsWith(HISTORY_OPEN);
          if (isHistory) handoff.push(part.text);
          else attached.push(part.title ? `${part.title}\n${part.text}` : part.text);
        } else {
          shown.push(part.text);
        }
        break;
      case "image":
        images.push({ data: part.data, mimeType: part.mimeType });
        break;
      case "forge_change_request":
      case "forge_issue":
      case "github_pr":
      case "github_issue":
        attached.push([`#${part.number} ${part.title}`, part.url, part.body ?? ""].filter(Boolean).join("\n"));
        break;
      case "review":
        attached.push(
          part.comments
            .map(
              (comment) => `${comment.filePath}:${comment.lineNumber} (${comment.context.hunkHeader})\n${comment.body}`,
            )
            .join("\n\n"),
        );
        break;
      case "uploaded_file":
        throw new Error(
          `${part.fileName} is on this machine, where a cloud agent can't read it. Paste its text instead.`,
        );
    }
  }
  const message = shown.join("\n\n");
  const rest = [message, ...attached].filter(Boolean);
  let fittedHandoff = handoff;
  if (maxBytes !== undefined && handoff.length > 0) {
    const restText = rest.join("\n\n");
    const overhead = restText ? Buffer.byteLength(restText) + 2 : 0;
    const budget = Math.max(0, maxBytes - overhead);
    fittedHandoff = fitHandoffBlocks(handoff, budget);
  }
  // Handoff precedes the message so the prompt ends with the user's message and attachments.
  const sent = [...fittedHandoff, ...rest].filter(Boolean).join("\n\n");
  return { shown: message, sent, images };
}

function fitHandoffBlocks(blocks: readonly string[], budget: number): string[] {
  const joined = blocks.join("\n\n");
  if (Buffer.byteLength(joined) <= budget) return [...blocks];
  const trimmed = trimChatHistory(joined, budget);
  return trimmed ? [trimmed] : [];
}

/** Keeps the header and newest lines of a `<chat-history-summary>` within `budget` UTF-8 bytes. */
function trimChatHistory(text: string, budget: number): string {
  if (budget < 128) return "";
  if (Buffer.byteLength(text) <= budget) return text;
  const openAt = text.indexOf(HISTORY_OPEN);
  const closeAt = text.lastIndexOf(HISTORY_CLOSE);
  if (openAt !== -1 && closeAt > openAt) {
    const inner = text.slice(openAt + HISTORY_OPEN.length, closeAt).replace(/^\n+|\n+$/g, "");
    const split = inner.indexOf("\n\n");
    const header = split === -1 ? "" : `${inner.slice(0, split)}\n\n`;
    const body = split === -1 ? inner : inner.slice(split + 2);
    const prefix = `${HISTORY_OPEN}\n${header}${OMITTED}`;
    const suffix = `\n${HISTORY_CLOSE}`;
    const room = budget - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    if (room > 64) {
      const tail = tailByBytes(body, room);
      return `${prefix}${tail}${suffix}`;
    }
  }
  const room = budget - Buffer.byteLength(OMITTED);
  return room > 32 ? `${OMITTED}${tailByBytes(text, room)}` : "";
}

function tailByBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes so we never split a multibyte code point.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  const sliced = buf.subarray(start).toString("utf8");
  const newline = sliced.indexOf("\n");
  return newline !== -1 && newline + 1 < sliced.length ? sliced.slice(newline + 1) : sliced;
}
