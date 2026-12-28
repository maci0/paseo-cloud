import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { Image } from "./types";

/** A Paseo message as the text and images a cloud CLI can take. */
export function readPrompt(input: ProviderPrompt["input"]): { shown: string; sent: string; images: Image[] } {
  if (input.type === "command") {
    const command = `/${input.name}${input.arguments ? ` ${input.arguments}` : ""}`;
    return { shown: command, sent: command, images: [] };
  }
  const shown: string[] = [];
  const attached: string[] = [];
  const images: Image[] = [];
  for (const part of input.content) {
    switch (part.type) {
      case "text":
        if ("mimeType" in part) attached.push(part.title ? `${part.title}\n${part.text}` : part.text);
        else shown.push(part.text);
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
  return { shown: message, sent: [message, ...attached].filter(Boolean).join("\n\n"), images };
}
