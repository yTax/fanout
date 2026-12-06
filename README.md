# fanout

fanout lets an orchestrator model running in Claude Code, agy or Codex hand implementation
tasks to cheaper models running in [OpenCode](https://opencode.ai). Each task runs in its own
git worktree against a contract (commands that must pass, path and cost limits). fanout runs
the contract checks itself, retries or escalates to another model on failure, and returns a
verified diff for review.

Status: early development. Nothing here is usable yet.

## Requirements

- [Bun](https://bun.sh) 1.2 or later
- OpenCode. Tested against 2.4.2.
- git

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
