# Agent Boundary

open-design-cli no longer adapts or proxies agent runtimes.

The daemon composes prompt text and prepares a project directory. Users run Claude Code, Codex, Cursor Agent, Gemini CLI, OpenCode, or another coding agent directly in `.od/projects/<id>`.

open-design-cli does not own:

- stream parsing
- tool-call rendering
- approval prompts
- interrupts
- model selection
- agent recovery

Any future agent-specific integration should be a thin launcher or documentation layer on top of `open-design prompt`, not a daemon stream proxy.
