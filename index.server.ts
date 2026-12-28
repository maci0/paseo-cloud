import type { PluginServerContext } from "@getpaseo/plugin/server";
import { Accounts } from "./server/accounts";
import { antigravity } from "./server/backends/antigravity";
import { claude } from "./server/backends/claude";
import { codex } from "./server/backends/codex";
import { grok } from "./server/backends/grok";
import { createCloudProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  const accounts = new Accounts();
  for (const backend of [claude, codex, grok, antigravity]) {
    server.registerProvider(createCloudProvider(backend, accounts));
  }
  return () => {};
}
