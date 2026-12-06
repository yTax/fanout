# fanout

fanout lets an orchestrator model running in Claude Code, agy or Codex hand implementation
tasks to cheaper models running in [OpenCode](https://opencode.ai). Each task runs in its own
git worktree against a contract (commands that must pass, path and cost limits). fanout runs
the contract checks itself, retries or escalates to another model on failure, and returns a
verified diff for review.

Status: early development. Dispatch, verification, review and merge work. Retries,
escalation, interactive questions and cost estimates for subscription models are not done yet.

## Requirements

- [Bun](https://bun.sh) 1.2 or later
- OpenCode. Tested against 2.4.2.
- git 2.38 or later

## Setup

fanout is not on npm yet. Clone it and install the dependencies:

```sh
git clone https://github.com/yTax/fanout
cd fanout
bun install
```

Register the MCP server with Claude Code. Run this in the project you want to work on, with
the path to your clone:

```sh
claude mcp add fanout -- bun /path/to/fanout/packages/cli/src/main.ts mcp
```

The first tool call starts a background daemon for that project. The daemon starts
`opencode serve`, keeps the task database in `.fanout/state.db` and keeps running after the
Claude Code session ends, so another session can pick up the same tasks. Worktrees go to the
user cache directory (`~/.cache/fanout/worktrees` on Linux, `%LOCALAPPDATA%\fanout\worktrees`
on Windows), not into the project.

## Tools

| Tool             | What it does                                                           |
| ---------------- | ---------------------------------------------------------------------- |
| `dispatch_task`  | Start a task in a new worktree. Returns at once.                       |
| `dispatch_tasks` | Start several tasks; `dependsOn` orders them.                          |
| `wait_tasks`     | Block until a task needs review or input, fails or finishes.           |
| `task_status`    | Status of one task or of all tasks.                                    |
| `task_result`    | Worker summary, check results, changed files and diff.                 |
| `review_task`    | `approve` merges into the base branch; `revise` or `reject` otherwise. |
| `cancel_task`    | Stop a task and remove its worktree. The branch is kept.               |

A task reaches `awaiting_review` only after fanout has run the contract's `typecheck`, `lint`
and `test` commands in the worktree and they passed. Approving squash-merges the task branch
into its base branch. If the base branch is checked out, fanout fast-forwards that checkout
with `git merge --ff-only`, which refuses rather than overwrite uncommitted changes to the
files the task touched; commit or stash them and approve again.

## Configuration

Settings come from `~/.config/fanout/config.json` (or `$XDG_CONFIG_HOME/fanout/config.json`),
then `.fanout/config.json` in the project, which wins. The JSON Schema is in
[`schema/config.schema.json`](schema/config.schema.json). A project config usually sets the
contract commands and any setup the worktrees need:

```json
{
  "$schema": "https://raw.githubusercontent.com/yTax/fanout/main/schema/config.schema.json",
  "contract": {
    "commands": {
      "typecheck": "bun run typecheck",
      "lint": "bun run lint",
      "test": "bun test"
    },
    "forbiddenPaths": ["migrations/**"]
  },
  "worktrees": { "setup": ["bun install --frozen-lockfile"] }
}
```

`.fanout/` gets its own `.gitignore`, which ignores everything in it except `config.json`.

Workers run with OpenCode permissions that block writes outside the worktree, reading `.env`
files, the network tools and `shell` patterns such as `git push` (see `sandbox` in the schema).

## CLI

```
fanout status [--active]   List the project's tasks
fanout daemon start        Start the daemon in the background
fanout daemon stop         Stop it
fanout daemon status       Show whether it runs, and where
fanout daemon run          Run it in the foreground (logs to stdout)
fanout mcp                 Serve the MCP tools over stdio
```

Run them with `bun /path/to/fanout/packages/cli/src/main.ts`. The background daemon logs to
`.fanout/daemon.log`.

## Development

```sh
bun install
bun run lint
bun run typecheck
bun test
```

`bun test` runs against a fake OpenCode server and needs no API keys. To check the adapter
against a real OpenCode install, run `bun run e2e`. It spawns `opencode serve` and makes a few
small model calls (default model `opencode-go/deepseek-v4.1-flash`, override with
`FANOUT_E2E_MODEL`).

Edit config schema changes in `packages/shared/src/config.ts`, then regenerate the JSON Schema
with `bun run gen:schema`.

## License

MIT
