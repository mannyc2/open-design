# open-design-cli

open-design-cli 现在是 daemon-first 工具：Bun CLI + 本地 daemon + 文件预览。

它不再提供浏览器聊天运行时。open-design-cli 负责创建项目目录、组合 `SKILL.md` / `DESIGN.md` 提示词、管理本地文件并提供预览；用户自己的本地 coding agent 负责聊天、流式输出、审批、中断和恢复。

## 快速开始

```bash
bun install
bun run serve

bun run od start
```

`bun run od start` 交互式选择技能、设计系统和代理工具（Claude Code 或 Codex CLI），创建项目并启动代理。

```bash
bun run od resume              # 恢复最近的项目
bun run od resume landing      # 按名称模糊匹配
bun run od preview             # 预览当前项目
```
