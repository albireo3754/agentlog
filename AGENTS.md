# AgentLog — Agent Guide

AgentLog captures Claude Code prompts and Codex CLI turn inputs, then appends them to the Obsidian Daily Note for today, grouped by project directory and session.

Run `agentlog doctor` before any other command. If a check fails, consult [CLI operations](playbooks/agentlog-operations/SKILL.md). Warnings alone do not fail the check.

## Protect user notes and local state

- Manage only `[agentlog]` lines and AgentLog-owned events. Preserve handwritten lines and legacy notes. Never resolve handwritten conflicts by blanket union or delete the recovery journal as cache.
- Resolve Daily Notes from `.obsidian/daily-notes.json` first, then the Obsidian CLI. Preserve the template. Never guess a path or create a template-less fallback. When bootstrap is blocked with Git sync enabled and the path known, retain the journal entry, create the note normally and replay.
- On macOS only explicit `open` may launch a supported Obsidian app bundle. Keep automatic calls non-launching.
- Never invoke `agentlog hook` or legacy `agentlog codex-notify` manually. Keep the binary in PATH after init. New Codex installs use `agentlog hook --source codex`.

## Choose the relevant playbook

- Install, diagnose, recover missing prompts or uninstall → [CLI operations](playbooks/agentlog-operations/SKILL.md). Default uninstall removes Claude integration and `~/.agentlog/`. Check the target and preserve recovery data.
- Change hooks, configuration, EnglishAsk or note format → [Integration contracts](playbooks/agentlog-integrations/SKILL.md). For merge and replay behavior see [Git sync](docs/git-sync.md).
- Find specs, source layout, local commands or metrics → [Development](playbooks/agentlog-development/SKILL.md). Bun is primary with Node.js 18+ fallback.

## Repository changes

Follow [WORKFLOW.md](WORKFLOW.md). Use `GH_HOST=github.com` for gh. Open an issue first, branch from develop with its number, and start bug fixes and features with a failing test. Both `bun run typecheck` and `bun test` must pass before commit. Push and open a PR against develop. Follow the independent review and Copilot review steps and wait for green CI before squash merge.
