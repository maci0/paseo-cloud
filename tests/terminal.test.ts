import { expect, test } from "bun:test";
import { openTerminal } from "../server/terminal";

const open = (script: string, ...args: string[]) =>
  openTerminal({ command: "/bin/sh", args: ["-c", script, "sh"], env: process.env as Record<string, string> }, args, {
    cwd: "/",
    rows: 60,
  });
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(check()).toBe(true);
}

test("a command gets a terminal of the right size and its arguments unchanged", async () => {
  const t = open('test -t 0 && test -t 1 && echo TTY; stty size; echo "$1"', '你好 "q" $HOME `id`');
  await until(() => t.exitCode() !== undefined);
  const said = t.screen.text().join("\n");
  expect(said).toContain("TTY");
  expect(said).toContain("60 200");
  expect(said).toContain('你好 "q" $HOME `id`');
});

test("keys reach the command and its exit code comes back", async () => {
  const t = open('echo READY; read x; echo "GOT:$x"; exit 3');
  await until(() => t.screen.text().join("\n").includes("READY"));
  t.send("yes\r");
  await until(() => t.exitCode() !== undefined);
  expect(t.screen.text().join("\n")).toContain("GOT:yes");
  expect(t.exitCode()).toBe(3);
});

test("closing ends a command that waits", async () => {
  const t = open("echo READY; sleep 60");
  await until(() => t.screen.text().join("\n").includes("READY"));
  const start = Date.now();
  await t.close();
  expect(t.exitCode()).not.toBeUndefined();
  expect(Date.now() - start).toBeLessThan(5000);
});
