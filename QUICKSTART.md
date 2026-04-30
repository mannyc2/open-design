# Quickstart

open-design-cli is a Bun-powered local daemon plus CLI. It does not ship a browser chat runtime.

## Install

```bash
bun install
```

From this repo, run the CLI as `bun run od <command>`.

For a global command, run `bun link` and use `open-design <command>`. The package also exposes `od`, but Unix already has `/usr/bin/od`, so `open-design` is the reliable global name.

## Start A New Project

```bash
bun run od start
```

That's it. `bun run od start` walks you through picking a skill, design system, and harness (Claude Code or Codex CLI), then:

1. Creates the project and working directory
2. Starts the daemon in the background if it isn't running
3. Passes the composed project instructions as the harness's initial message
4. Launches your harness in the project directory — you're working

For scripting or if you already know what you want:

```bash
bun run od start --name "My Landing Page" --skill web-prototype --design-system web-prototype --harness claude
```

## Resume A Project

```bash
bun run od resume             # most recently updated project
bun run od resume landing    # fuzzy-match by name
```

Refreshes the composed instructions and launches the same harness you used last time.

## Preview

```bash
bun run od preview            # current project
bun run od preview <id>       # specific project
```

Opens the daemon-served project file, defaulting to `index.html`.

## Other Commands

```bash
bun run od serve              # start daemon manually (start/resume do this for you)
bun run od list               # list all projects
bun run od prompt             # print current project's system prompt
bun run od skills             # list available skills
bun run od designs            # list available design systems
bun run od files              # list current project's files
```

When `project-id` is omitted, commands use the current project set by `start` or `resume`.

## Verify

```bash
bun test
bun run typecheck
```

## File Map

```text
open-design-cli/
├── daemon/                    # Bun CLI + Express daemon
│   ├── cli.ts                 # CLI command dispatcher
│   ├── server.js              # daemon APIs, previews, artifacts
│   ├── prompt.js              # project prompt assembly
│   └── prompts/               # system prompt layers
├── skills/                    # SKILL.md libraries
├── design-systems/            # DESIGN.md libraries
├── assets/frames/             # shared device frames
└── .od/
    ├── app.sqlite             # project metadata
    ├── artifacts/             # saved artifacts
    └── projects/<id>/         # agent working directories
```
