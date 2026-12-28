# How the vendors' CLIs behave

Observed on 2026-12-28 with Claude Code 2.1.358, Codex 0.180.0, Grok 2.0.25 and Antigravity CLI 1.6.4. Only the official CLIs are used. The vendors' private endpoints are not.

## Claude Code

- `claude --cloud=<prompt>` starts a session and works only in a terminal. It prints the session's ID and exits. It can first ask to trust the folder or to upload the repository, with No preselected. An interrupted start can leave a session nobody knows, so a start is never aborted.
- `claude -p --cloud <id>` sends a follow-up and returns before the reply.
- `claude -p --teleport <id>` copies the session into a local transcript. A `UserPromptSubmit` hook that exits with 2 ends that run before a model is called. Rows of the cloud have `remoteSourced: true` and stable UUIDs.
- A copy made during a turn closes the open tool call ("Tool call result not in this copy") and adds a reply with the model `<synthetic>`. Both get new UUIDs in each copy and are skipped.
- `--teleport` insists on a checkout with the session's remote and would switch its branch. An empty repository with the same `remote.origin.url` satisfies it.
- A limit is an assistant row with `apiError: "usage_limit_reached"` and the reset time.
- No command stops a cloud session.

## Codex

- `codex exec [resume] --cloud --json` streams a turn. Item IDs restart with every turn. Commands the cloud runs are not reported.
- SIGINT stops the cloud turn. The signal is held until the thread's ID is known, for at most 20 s.
- A turn started by another process can't be followed.

## Grok Build

- `grok cloud send --format=json` starts an agent and returns its ID.
- Over ACP (`grok agent stdio`), `session/load` with that ID replays the conversation, `session/prompt` continues it and `session/cancel` stops it. A load takes up to 15 s while the machine starts.
- A turn that runs already is named in `_x.ai/queue/changed` right after the load, and ends with `turn_completed` in `_x.ai/session_notification`.
- An untrusted folder is refused. `grok --trust cloud send` trusts it, after the user agreed.

## Antigravity

- `--remote-agent` is refused with `--print` and `--hub`. `agy --remote-agent acp` accepts it and runs the agent on the local machine, so it must not be used.
- In the terminal interface, the footer says `esc to cancel` during a turn and `? for shortcuts` after it. A step is one folded line, and its output is not shown.
- Ctrl+D twice leaves without stopping the agent and prints the conversation's ID. `--conversation` returns to it.
- The remote machine starts without a repository.
- `onboardingComplete: false` in `~/.gemini/antigravity-cli/cache/onboarding.json` means the interface opens its first-run setup, which can ask for consent. The plugin leaves that to the user.
