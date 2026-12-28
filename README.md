# paseo-cloud

A [Paseo](https://paseo.sh) plugin that runs agents in their vendors' clouds: Claude Code cloud sessions, Codex Cloud, Grok Build cloud agents and Antigravity remote agents. Each is a provider in Paseo, so they start, stream, stop and take follow-ups like local agents, and keep working while your computer is off.

With [paseo-subscriptions](https://github.com/maci0/paseo-subscriptions) installed they run on any of its accounts, and a conversation can move to another account by hand or when one reaches its limit.

[OVERVIEW.md](OVERVIEW.md) describes what each vendor supports, how a move works and what is stored.

## Install

Requires Paseo 0.18.0 or later (tested with 0.22.4), Linux or macOS (untested), and the CLIs of the clouds you use (`claude`, `codex`, `grok`, `agy`), signed in.

```sh
paseo plugin install /path/to/paseo-cloud
```

Then choose Claude Code Cloud, Codex Cloud, Grok Build Cloud or Antigravity Cloud as the provider of a new agent:

```sh
paseo run --provider claude-cloud --cwd ~/project "Fix the failing test and open a pull request"
```

A Paseo built without Node.js compiles the plugin the first time it loads, which takes a minute or more.

## Development

```sh
bun install
bun run lint
bun run format:check
bun run typecheck
bun test
paseo plugin reload paseo-cloud
```

`server/provider.ts` holds sessions, accounts and moves. `server/backends/` has one file per vendor, each driving that vendor's CLI. The tests use recorded output and a scripted backend, and never start a cloud agent.

[docs/vendors.md](docs/vendors.md) records how each CLI behaves and why it is driven the way it is. [docs/provenance.md](docs/provenance.md) is the change ledger.

## Licence

MIT, see [LICENSE](LICENSE).
