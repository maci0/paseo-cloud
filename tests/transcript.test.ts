import { expect, test } from "bun:test";
import { readPrompt } from "../server/prompt";
import { handoffPrompt, trim } from "../server/transcript";

test("a handoff keeps the newest entries, fences them and ends with the message", () => {
  const history = [
    { role: "user" as const, text: "x".repeat(47_000) },
    { role: "agent" as const, text: "y".repeat(2_000) },
  ];
  const prompt = handoffPrompt("go on", history, { id: "c" }, "FENCE");
  expect(prompt).toContain("FENCE\n[earlier messages left out]\n[agent] yy");
  expect(prompt).not.toContain("xxx");
  expect(prompt).toEndWith("y\nFENCE\n\nThe user's message for you:\n\ngo on");
  expect(trim([{ role: "user", text: "é" }], 11)).toEqual([]);
});

test("a message keeps what its attachments say, and a file on this machine is refused", () => {
  const issue = { type: "forge_issue", number: 7, title: "Crash", url: "https://example.com/7", body: "It crashes" };
  expect(readPrompt({ type: "message", content: [{ type: "text", text: "fix" }, issue] } as never)).toEqual({
    shown: "fix",
    sent: "fix\n\n#7 Crash\nhttps://example.com/7\nIt crashes",
    images: [],
  });
  expect(readPrompt({ type: "command", name: "review", arguments: "now" } as never).sent).toBe("/review now");
  const file = { type: "uploaded_file", fileName: "a.pdf" };
  expect(() => readPrompt({ type: "message", content: [file] } as never)).toThrow("a.pdf is on this machine");
});
