# Cloud agents

Run Claude Code, Codex, Grok Build and Antigravity agents in their vendors' clouds from Paseo. The agent works on a machine of the vendor, so it goes on when you close Paseo or turn the computer off. Paseo shows its messages, commands and results, and you answer it like any other agent.

## Setup

Requires Paseo 0.18.0 or later.

- Install and sign in to the CLI of each cloud you want: `claude`, `codex`, `grok` or `agy`. The plugin only uses these CLIs, on Linux or macOS.
- The cloud must be able to reach your repository. Claude Code, Codex and Grok work from its Git remote; connect it to the vendor first if they ask for that.
- For several accounts, install `paseo-subscriptions` and add them there.
- `providerOptions.environment` of the Codex Cloud provider selects a Codex Cloud environment.

## What each cloud can do

| | Claude Code | Codex | Grok Build | Antigravity |
|---|---|---|---|---|
| Follow-up messages | yes | yes | yes | yes |
| Text while it is written | in steps, every 2 to 15 s | yes | yes | in steps |
| Commands and their output | yes | no, the CLI leaves them out | yes | commands only |
| Stop | no, only on claude.ai | yes | yes | yes |
| Images | no | yes | after the first message | no |
| Change the model later | no | yes | yes | yes |
| Pick up a running turn after a restart | yes | no | yes | yes |
| Starts with the repository | yes | yes | yes | no, it is told the remote and clones it |

Antigravity is a beta: its CLI offers remote agents only in the terminal interface, so the plugin reads its screen.

The CLIs sometimes ask first, for example to upload a repository that isn't on GitHub or to trust a folder. The question appears as a permission in Paseo.

## Accounts

In clients that support provider controls, the **Account** menu appears when multiple accounts are available.

- **Auto** picks a usable account by priority, then the default one, then the least used, and stays on it. When it reaches a limit, the plugin submits the same message on the next account. Actions already taken in the first session can run again.
- Picking an account keeps the agent there. At a limit the turn fails with the reset time, and you choose.
- Changing the control moves the conversation with your next message.
- `/account` lists the accounts and `/account <name>` or `/account auto` changes it, in TurboPaseo tpui and other clients without the control.

Vendors don't let one account open another's cloud session, so a move starts a new session. It gets the conversation so far and the branch the old agent pushed, if any. **Work that was not pushed stays behind.** Paseo says so in the chat and links the old session.

An added Antigravity account needs its first-run setup once, in a terminal. Until then the plugin skips it and shows the command to run.

## Data

- Prompts, attached text and, with your permission, the repository go to the vendor whose cloud you chose, through its own CLI.
- A move sends the conversation so far to the new account.
- The plugin reads the account list, limits and usage that `paseo-subscriptions` stores on the daemon machine and never changes them. It doesn't read or store tokens.
- `<PASEO_HOME>/paseo-cloud` holds one record per agent: its cloud session, its account and up to 48 KB of its conversation. They stay when you remove an agent.

## Limits

- Files uploaded from this machine can't be sent. Paste their text.
- Cloud agents don't get Paseo's tools, MCP servers or system prompt.
- Archiving an agent in Paseo leaves its cloud session with the vendor.
- Reading a Claude Code session copies it to this machine for a moment. The copy is deleted after each read.
- After a daemon restart in the middle of a turn, a step that was running appears a second time with its result.
- The CLIs change often. A new version can break a provider until the plugin is updated.
