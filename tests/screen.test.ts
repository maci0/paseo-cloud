import { expect, test } from "bun:test";
import { readScreen, rowOf } from "../server/backends/antigravity";
import { Screen } from "../server/screen";
import { findDialog } from "../server/terminal";
import screens from "./fixtures/antigravity-screens.json";

const PROMPT = "Run the shell command: hostname; pwd . Then reply with only the hostname. Do not clone anything.";

test("a screen follows cursor moves, erases and sequences split between chunks", () => {
  const screen = new Screen(20, 4);
  screen.write("one\r\ntwo\r\n\u001b[1mthree\u001b[0m\u001b[");
  screen.write("2A\r\u001b[KONE\u001b[1B\rT\u001b]0;title\u0007!");
  expect(screen.text().slice(0, 3)).toEqual(["ONE", "T!o", "three"]);
});

test("lines that scroll off a screen are kept, and the alternate screen is dropped on exit", () => {
  const screen = new Screen(10, 2);
  screen.write("a\r\nb\r\nc\u001b[?1049hmenu\u001b[?1049l!");
  expect(screen.text()).toEqual(["a", "b", "c!"]);
});

test("Antigravity's screen shows a running step, then the reply under it", () => {
  expect(readScreen(screens.settingUp, PROMPT, PROMPT)).toEqual({ state: "running", items: [], error: null });
  expect(readScreen(screens.stepRunning, PROMPT, PROMPT)).toMatchObject({
    state: "running",
    items: [{ kind: "step", label: "Running (hostname; pwd)", running: true }],
  });
  const done = readScreen(screens.done, PROMPT, PROMPT);
  expect(done).toEqual({
    state: "idle",
    items: [
      { kind: "step", label: "Ran (hostname; pwd)", running: false },
      { kind: "text", text: "devbox" },
    ],
    error: null,
  });
  expect(rowOf("1", done.items[0]!)).toMatchObject({
    type: "tool_call",
    status: "completed",
    detail: { type: "shell", command: "hostname; pwd" },
  });
  expect(readScreen(screens.done, null, PROMPT)).toEqual(done);
});

test("Antigravity's screen after coming back: the message's own lines aren't a reply", () => {
  const first = screens.reattached.findIndex((line) => line.startsWith("> Reply with"));
  expect(readScreen(screens.reattached, null, "Reply with the word back.").items).toEqual([
    { kind: "text", text: "back" },
  ]);
  const earlier = [...screens.reattached.slice(0, first - 1), ...screens.reattached.slice(-4)];
  const message =
    "Run the shell command: sleep 15; hostname . Then reply with only the hostname. Do not clone anything.";
  expect(readScreen(earlier, null, message).items).toEqual([
    { kind: "step", label: "Ran (sleep 15; hostname)", running: false },
    { kind: "text", text: "Running the command now.\n\ndevbox" },
  ]);
});

test("Antigravity's screen: only the last message counts, and notices aren't replies", () => {
  const rule = "─".repeat(60);
  const lines = [
    rule,
    "> first",
    "  old answer",
    "> a longer second message that the terminal",
    "  wraps",
    "",
    "▸ Thought Process",
    "  new answer",
    "",
    "  > quoted",
    " ┃ Introducing something",
    rule,
    ">",
    rule,
    "? for shortcuts      remote",
  ];
  expect(
    readScreen(
      lines,
      "a longer second message that the terminal wraps",
      "a longer second message that the terminal wraps",
    ).items,
  ).toEqual([{ kind: "text", text: "new answer\n\n> quoted" }]);
  const limited = [
    ...lines.slice(0, 5),
    "⚠ Third-party quota reached. Resets in 1h2m.",
    "Error ID: 1",
    ...lines.slice(11),
  ];
  expect(
    readScreen(
      limited,
      "a longer second message that the terminal wraps",
      "a longer second message that the terminal wraps",
    ),
  ).toMatchObject({
    items: [],
    error: "Third-party quota reached. Resets in 1h2m.",
  });
});

test("a yes-or-no dialog is read with the keys that answer it", () => {
  const dialog = findDialog([
    "─".repeat(80),
    " Upload this repository to Anthropic?",
    " /work/repo",
    "",
    " This cloud session isn't starting from GitHub.",
    "",
    " ❯ No, don't start the session",
    "   Yes, upload it and don't ask again for this repository",
    "",
    " enter to confirm · esc to cancel",
  ]);
  expect(dialog).toMatchObject({
    title: "Upload this repository to Anthropic?",
    description: "/work/repo\nThis cloud session isn't starting from GitHub.",
    allow: "Yes, upload it and don't ask again for this repository",
    allowKeys: "\u001b[B\r",
    denyKeys: "\r",
  });
  expect(findDialog(["Created cloud session: Title"])).toBeNull();
});
