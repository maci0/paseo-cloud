import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { Screen } from "./screen";
import type { Launch } from "./types";

const COLUMNS = 200;

export interface Terminal {
  screen: Screen;
  /** Null while it runs. */
  exitCode(): number | null | undefined;
  send(keys: string): void;
  close(): Promise<void>;
}

export interface TerminalOptions {
  cwd: string;
  rows: number;
}

/**
 * Run a CLI in a pseudo-terminal, through the `script` command that Linux and macOS both have: a
 * plugin can't ship a native pseudo-terminal module. Arguments travel in the environment, so the
 * shell never parses them.
 */
export function openTerminal(launch: Launch, args: readonly string[], options: TerminalOptions): Terminal {
  if (process.platform === "win32") throw new Error("This provider needs Linux or macOS.");
  const words = [launch.command, ...launch.args, ...args];
  const env: Record<string, string> = { ...launch.env, TERM: "xterm-256color", SHELL: "/bin/sh" };
  words.forEach((word, index) => {
    env[`PASEO_CLOUD_ARG_${index}`] = word;
  });
  const names = words.map((_, index) => `PASEO_CLOUD_ARG_${index}`);
  const script = [
    `stty cols ${COLUMNS} rows ${options.rows}`,
    `set -- ${names.map((name) => `"$${name}"`).join(" ")}`,
    `unset ${names.join(" ")}`,
    'exec "$@"',
  ].join("; ");
  const command =
    process.platform === "darwin" ? ["-q", "/dev/null", "/bin/sh", "-c", script] : ["-qfec", script, "/dev/null"];
  // Node's "pipe" is a socket, and the `script` of macOS refuses a socket as stdin. `cat` puts a real pipe between them.
  const [file, fileArgs]: [string, string[]] =
    process.platform === "darwin"
      ? ["/bin/bash", ["-c", 'exec script "$@" < <(exec cat 2>/dev/null)', "script", ...command]]
      : ["script", command];
  const child = spawnProcess(file, fileArgs, { cwd: options.cwd, env, stdio: "pipe" });
  const screen = new Screen(COLUMNS, options.rows);
  let exit: number | null | undefined;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    // CLIs wait for the answer to these: what terminal this is, and where its cursor stands.
    if (chunk.includes("\u001b[c") || chunk.includes("\u001b[0c")) child.stdin.write("\u001b[?1;2c");
    if (chunk.includes("\u001b[6n")) child.stdin.write("\u001b[1;1R");
    screen.write(chunk);
  });
  // The command's own output comes through the terminal, so this is `script` saying why it can't run.
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => screen.write(chunk));
  child.stdin.on("error", () => {});
  const closed = new Promise<void>((resolve) => {
    child.on("error", () => {
      exit = 127;
      screen.write("The script command is missing. Install util-linux.");
      resolve();
    });
    child.on("close", (code) => {
      exit = code ?? 1;
      resolve();
    });
  });
  return {
    screen,
    exitCode: () => exit,
    send: (keys) => {
      if (exit === undefined) child.stdin.write(keys);
    },
    close: async () => {
      if (exit !== undefined) return;
      await terminateProcess(child, "SIGTERM");
      const timer = setTimeout(() => void terminateProcess(child, "SIGKILL"), 2_000);
      await closed;
      clearTimeout(timer);
    },
  };
}

export interface Dialog {
  title: string;
  description: string;
  allow: string;
  deny: string;
  /** Keys that choose each answer. */
  allowKeys: string;
  denyKeys: string;
}

const RULE = /^[\s─━═▔▁]*[─━═▔▁]{8,}[\s─━═▔▁]*$/;
const OPTION = /^\s*([❯>]\s+)?(?:\d+\.\s+)?((?:Yes|No)\b.*)$/;

/** The yes-or-no question a CLI shows in place of its output, if it shows one. */
export function findDialog(lines: readonly string[]): Dialog | null {
  const footer = lines.findLastIndex((line) => /enter (?:to )?confirm/i.test(line));
  if (footer === -1) return null;
  const rule = lines.slice(0, footer).findLastIndex((line) => RULE.test(line));
  const block = lines.slice(rule + 1, footer);
  const options = block.flatMap((line) => {
    const match = OPTION.exec(line);
    return match ? [{ selected: Boolean(match[1]), label: (match[2] as string).trim() }] : [];
  });
  const selected = options.findIndex((option) => option.selected);
  const allow = options.findIndex((option) => option.label.startsWith("Yes"));
  const deny = options.findIndex((option) => option.label.startsWith("No"));
  if (selected === -1 || allow === -1 || deny === -1) return null;
  const text = block.filter((line) => line.trim() && !OPTION.test(line)).map((line) => line.trim());
  const move = (to: number) => `${(to > selected ? "\u001b[B" : "\u001b[A").repeat(Math.abs(to - selected))}\r`;
  return {
    title: text[0] ?? "The CLI needs an answer",
    description: text.slice(1).join("\n"),
    allow: (options[allow] as { label: string }).label,
    deny: (options[deny] as { label: string }).label,
    allowKeys: move(allow),
    denyKeys: move(deny),
  };
}
