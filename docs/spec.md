# Product Spec

## Product In One Sentence

open-design-cli is a daemon-first toolkit that turns local `SKILL.md` and `DESIGN.md` files into strong prompts and previewable project folders for the user's own coding agent.

## Core Bets

- Skills are files, not plugins.
- Design systems are Markdown files, not hidden theme state.
- Prompt composition is the product boundary.
- The daemon owns projects, files, previews, and artifacts.
- The user's local agent owns the implementation loop.

## User Scenarios

### Prototype

Create a project with a prototype skill and design system, print the prompt, run a local agent in the project directory, and preview the generated `index.html`.

### Deck

Create a deck project, compose the prompt with the deck framework directive, run the agent locally, and preview the generated HTML deck.

### Template

Create a project from saved template metadata, include template references in the prompt, and let the local agent adapt the files.

### Design System

Use a design-system skill to produce or refine a `DESIGN.md`, then reuse that file across future projects.

## Non-Goals

- No browser chat runtime.
- No browser API fallback.
- No hosted model router.
- No agent stream proxy.
- No frontend framework dependency for the core workflow.

## Success Criteria

- `bun install && bun run serve` starts the daemon.
- `open-design new` creates a project folder.
- `open-design prompt <id>` prints complete plain text.
- A local agent can build inside `.od/projects/<id>`.
- `open-design preview <id>` opens a daemon-served file.
- `/api/chat` does not exist.
