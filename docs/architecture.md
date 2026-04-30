# Architecture

open-design-cli is a Bun-powered local daemon plus CLI.

```text
+--------+       +--------------------+       +----------------------+
| od CLI | ----> | open-design-cli daemon | ----> | .od/projects/<id>/   |
+--------+       +--------------------+       +----------------------+
    |                     |
    |                     +-- SQLite project metadata
    |                     +-- skill registry
    |                     +-- design-system registry
    |                     +-- prompt composition
    |                     +-- project file APIs
    |                     +-- artifact serving
    |                     +-- preview rendering
    |
    +-- prints cwd, prompt, and preview URL
```

## Runtime

- Bun runs the CLI and daemon entrypoints.
- Express serves daemon APIs.
- `bun:sqlite` stores project metadata.
- Project files live under `.od/projects/<id>`.
- Saved artifacts live under `.od/artifacts`.
- Shared frames are served from `assets/frames`.

## Prompt Flow

1. `open-design new` creates a project record and working directory.
2. `open-design prompt <id>` loads the project, active skill, active design system, metadata, template references, and existing files.
3. `daemon/prompt.js` calls `daemon/prompts/system.ts`.
4. The prompt is printed as plain text or returned by `GET /api/projects/:id/prompt`.
5. The user passes that prompt to their local agent in `.od/projects/<id>`.

## Daemon APIs

The daemon exposes projects, files, prompt retrieval, skills, design systems, examples, previews, artifacts, and frames.

It does not expose an agent chat endpoint. `/api/chat` is intentionally removed.

## Agent Boundary

open-design-cli prepares context and hosts files. The local agent owns chat, streaming, approvals, interrupts, and recovery.
