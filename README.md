# open-design-cli

open-design-cli is a daemon-first toolkit for local design generation with your own coding agent.

It does not provide a browser chat runtime. Instead, it creates project folders, composes strong prompts from `SKILL.md` and `DESIGN.md`, and serves generated files for preview while your preferred local agent owns chat, streaming, approvals, interrupts, and recovery.

## Core Workflow

```bash
bun install
bun run od start        # pick skill, design system, harness -> you're working
```

`bun run od start` interactively selects a skill, design system, and harness (Claude Code or Codex CLI), creates the project, starts the daemon, passes the composed instructions as the harness's initial message, and launches the harness. One command.

```bash
bun run od resume              # resume most recent project
bun run od resume landing      # fuzzy-match by name
bun run od preview             # open preview for current project
```

## What open-design-cli Owns

- project records and working directories under `.od/projects/<id>`
- reusable skill libraries under `skills/**/SKILL.md`
- reusable design systems under `design-systems/**/DESIGN.md`
- prompt composition from skills, design systems, metadata, templates, and preflight rules
- daemon APIs for projects, files, skills, design systems, prompts, artifacts, and previews
- static serving for generated files and shared device frames

## What open-design-cli Does Not Own

- agent chat UI
- browser-based agent streaming
- tool approval UX
- interrupts
- agent session recovery
- browser API fallback

Use Claude Code or Codex CLI directly via `bun run od start` / `bun run od resume`.

## CLI

Use `bun run od <command>` from this repo, or `bun link` and run `open-design <command>` globally. The short `od` bin is provided, but many Unix systems already ship `/usr/bin/od`, so `open-design` is the collision-free global command.

```bash
open-design start   [--name <n>] [--skill <id>] [--design-system <id>] [--harness claude|codex]
open-design resume  [query] [--harness claude|codex]
open-design serve   [--port <n>] [--no-open]
open-design new     --name <name> [--skill <id>] [--design-system <id>] [--kind <kind>] [--json]
open-design prompt  [project-id]
open-design preview [project-id] [--file <path>]
open-design list    [--json]
open-design skills  [--json]
open-design designs [--json]
open-design files   [project-id] [--json]
```

When `project-id` is omitted, commands fall back to the current project (set by `start` or `resume`).

## Daemon API

```http
GET  /api/health
GET  /api/projects
POST /api/projects
GET  /api/projects/:id
GET  /api/projects/:id/prompt
GET  /api/projects/:id/files
GET  /api/projects/:id/raw/*
GET  /api/projects/:id/files/:name/preview
GET  /api/skills
GET  /api/skills/:id
GET  /api/skills/:id/example
GET  /api/design-systems
GET  /api/design-systems/:id
GET  /api/design-systems/:id/preview
GET  /api/design-systems/:id/showcase
GET  /artifacts/*
GET  /frames/*
```

`/api/chat` is intentionally gone.

## Development

```bash
bun install
bun test
bun run typecheck
```

See [QUICKSTART.md](QUICKSTART.md) for the shortest runnable path.
