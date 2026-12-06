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

## License

MIT
