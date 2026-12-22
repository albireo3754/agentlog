---
name: agentlog-operations
description: Set up, diagnose, repair, backfill or remove AgentLog integrations for Claude Code and Codex.
---

# AgentLog CLI operations

Run `agentlog doctor` first. Check the intended target and its removal effects before uninstalling. After setup or repair, run doctor again to verify the target integration. For missing entries, inspect `backfill --dry-run` before writing. For Git sync recovery, follow [the journal rules](../../docs/git-sync.md).

## Quick Reference

- Config: `~/.agentlog/config.json`
- Hook registered in: `~/.claude/settings.json`
- Codex hook registered in: `~/.codex/hooks.json`
- Config and local recovery journal: `~/.agentlog/` (Git sync events under `journal/`)
- Config dir override: `AGENTLOG_CONFIG_DIR`

Before running any other command, run `agentlog doctor` to verify the installation is healthy.

## Commands

### `agentlog init [vault] [--plain] [--claude | --codex | --all]`

Saves config and registers the integration hook(s).

| Flag | Effect |
|------|--------|
| (none) | Claude hook only (default) |
| `--claude` | Claude hook only (explicit) |
| `--codex` | Codex hook only; requires `codex` binary in PATH |
| `--all` | Claude hook + Codex hook; requires `codex` binary in PATH |
| `--plain` | Write to a plain folder instead of an Obsidian vault |

- `vault` argument is optional. Without it, the command auto-detects installed Obsidian vaults.
- In non-TTY mode (piped stdin), a single detected vault is selected automatically.
- With `--plain`, the target must be an existing directory; no `.obsidian` check is performed.

What `init` does (Claude target):
1. Validates the vault path (checks for `.obsidian/` directory)
2. Writes `~/.agentlog/config.json`
3. Registers `agentlog hook` in `~/.claude/settings.json` under `UserPromptSubmit`

What `init --codex` does additionally:
1. Verifies `codex` binary is in PATH
2. Registers a `UserPromptSubmit` command hook in `~/.codex/hooks.json`
3. The hook command is `agentlog hook --source codex`; review/trust it in Codex with `/hooks` if prompted

Example:
```
agentlog init ~/Obsidian
agentlog init --codex ~/Obsidian
agentlog init --all ~/Obsidian
agentlog init --plain ~/notes
```

Expected output (Claude):
```
Config saved: /Users/you/.agentlog/config.json
  vault: /Users/you/Obsidian
  Obsidian CLI: detected (1.12.3)
Hook registered: /Users/you/.claude/settings.json

AgentLog is ready. Claude Code prompts will be logged to your Daily Note.
```

### `agentlog detect`

Lists all detected Obsidian vaults and Obsidian CLI status. Does not modify any config.

- On macOS: reads `~/Library/Application Support/Obsidian/obsidian.json`
- All platforms: checks `~/Obsidian`, `~/Documents/Obsidian`, `~/Notes`, `~/Documents/Notes`

Example:
```
agentlog detect
```

Expected output:
```
Detected Obsidian vaults:
  1) /Users/you/Obsidian

Obsidian CLI: /usr/local/bin/obsidian (1.12.3)
```

### `agentlog doctor`

Runs health checks and prints a status table. Exits with code 1 if any required check fails.

Checks performed (in order):

| Check label | What it verifies | Fail = error or warn? |
|-------------|------------------|-----------------------|
| `binary` | `agentlog` is in PATH | error |
| `vault` | Config exists and vault path is valid | error |
| `obsidian` | Obsidian.app is installed (macOS only) | error |
| `cli` | Obsidian CLI binary found | warn |
| `cli-ver` | CLI version meets minimum | warn |
| `cli-app` | Obsidian app responds to CLI | warn |
| `daily` | Today's Daily Note exists | warn |
| `hook` | Hook registered in `~/.claude/settings.json` and using a Claude-compatible string matcher | error (warn if Codex-only and missing) |
| `codex-bin` | `codex` binary in PATH (if Codex configured) | error |
| `codex` | Codex hook registered in `~/.codex/hooks.json` (if configured) | error |

Warnings (⚠️) do not affect the exit code. Errors (❌) cause exit code 1.

Example:
```
agentlog doctor
```

### `agentlog open`

Opens today's Daily Note in Obsidian using the Obsidian CLI (`obsidian daily`). Requires Obsidian 1.12.4+ with CLI enabled and Obsidian app running.

Example:
```
agentlog open
```

### `agentlog backfill [date] [--source all|claude|codex] [--dry-run] [--format text|json]`

Scans local Claude Code and Codex session JSONL files for missed user prompts and appends entries that are not already present in the target Daily Note. Defaults to today and both sources.

Example:
```
agentlog backfill
agentlog backfill 2026-06-19 --source codex
agentlog backfill --dry-run --format json
```

### `agentlog uninstall [-y] [--codex | --all]`

Removes AgentLog integration(s).

| Flag | Effect |
|------|--------|
| (none) | Remove Claude hook from `~/.claude/settings.json` + delete `~/.agentlog/` |
| `--codex` | Remove Codex hook from `~/.codex/hooks.json`; also unregister/restore legacy AgentLog `notify` in `~/.codex/config.toml` when present |
| `--all` | Remove Claude hook + Codex hook + legacy Codex notify + delete `~/.agentlog/` |
| `-y` | Skip confirmation prompt |

Example:
```
agentlog uninstall -y
agentlog uninstall --codex -y
agentlog uninstall --all -y
```

### `agentlog version`

Prints version and build identity.

- In prod installs: `AgentLog 0.x.y`
- In dev (git checkout): also prints `channel: dev` and `commit: <sha>`

Override channel with `AGENTLOG_PHASE=dev` or `AGENTLOG_PHASE=prod`.

## Operational Rules

1. Run `agentlog doctor` before other commands to verify the setup is healthy.
2. Run `agentlog init` before `agentlog hook` will work. The hook exits silently if config is missing.
3. Do not call `agentlog hook` or `agentlog codex-notify` manually — they are registered as callbacks. New Codex installs use `agentlog hook --source codex`.
4. The `agentlog` binary must stay in PATH after `init`, because Claude Code invokes `agentlog hook` by name.
5. Re-running `agentlog init` is safe — it merges into the existing config.
6. `--claude` and `--codex` flags are mutually exclusive. Use `--all` for both.

## Error Recovery

| Symptom | Fix |
|---------|-----|
| `[agentlog] not initialized. Run: agentlog init ~/path/to/vault` in Claude Code output | `agentlog init ~/path/to/vault` |
| `doctor` shows `vault` ❌ — `.obsidian not found` | Open the folder in Obsidian, then re-run `agentlog init` |
| `doctor` shows `hook` ❌ — `not registered` | `agentlog init` |
| `doctor` shows `codex` ❌ — `not registered` | `agentlog init --codex ~/path/to/vault` |
| `doctor` shows `codex-bin` ❌ — `not found in PATH` | Install Codex CLI, then `agentlog init --codex ~/path/to/vault` |
| `Error: Codex CLI not found in PATH` on `init --codex` | Install Codex CLI first |
| `Warning: Obsidian vault not detected at: ...` on `init` | Pass `--plain` for a plain folder, or open the folder in Obsidian first |
| `doctor` reports ⚠️ warnings only | Warnings are non-fatal; only ❌ errors block completion |
| Codex hook is still registered after default `uninstall` | Remove Codex only with `agentlog uninstall --codex`. Use `agentlog uninstall --all -y` only for confirmed full removal, including local data |
