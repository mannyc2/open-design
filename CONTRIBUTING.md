# Contributing

open-design-cli is daemon-first. Do not add a browser chat runtime or agent stream proxy.

## Setup

```bash
bun install
bun test
bun run typecheck
```

## Development

```bash
bun run serve
bun daemon/cli.ts new --name "Demo" --skill web-prototype --design-system default
bun daemon/cli.ts prompt <project-id>
bun daemon/cli.ts preview <project-id>
```

## Code Expectations

- Keep prompt composition daemon-owned.
- Use `Bun.argv` plus `parseArgs` from `util` for CLI option parsing.
- Keep CLI output scriptable; add `--json` where useful.
- Prefer existing daemon helpers over duplicated filesystem or database logic.
- Keep edits scoped to the feature or fix.
