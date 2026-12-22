---
name: agentlog-integrations
description: Change or debug hook callbacks, config, Daily Note output, Obsidian bootstrap, EnglishAsk or Git sync replay.
---

# AgentLog integration contracts

Check [the data safeguards and verification rules](../../AGENTS.md) before changing a callback. Preserve user-written content and check the affected output format. For setup failures, use [CLI operations](../agentlog-operations/SKILL.md).

### `agentlog hook` (internal)

Invoked automatically by Claude Code or Codex on `UserPromptSubmit`. Do not call directly.

Reads JSON from stdin, extracts prompt and cwd, and appends an entry to the Daily Note. Use `agentlog hook --source codex` for Codex hook registration. Fails silently — never interrupts the host agent.

### `agentlog codex-notify` (legacy internal)

Legacy handler for older Codex `notify` installs on `agent-turn-complete`. Do not use for new Codex installs.

## Integration Points

### Claude Code Hook

- Event: `UserPromptSubmit`
- Registered in: `~/.claude/settings.json`
- Invocation: `agentlog hook` (receives JSON on stdin)
- Input fields used: `prompt`, `session_id`, `cwd`

### Codex CLI Hook

- Event: `UserPromptSubmit`
- Registered in: `~/.codex/hooks.json` as `agentlog hook --source codex`
- Codex may require hook review/trust through `/hooks` before non-managed hooks run

### Obsidian CLI

- Used to resolve the Daily Note path from `.obsidian/daily-notes.json`, then `obsidian daily:path`
- Used to bootstrap a missing Daily Note via `obsidian daily` before AgentLog writes, preserving the user's Daily Notes template
- On macOS, app-bundle CLI calls (including symlinks) first check the installer version without executing it. Automatic hook/detect/doctor calls require an already-running app; only explicit `open` may launch a supported installer. Standalone wrappers and other OSes keep their existing behavior.
- When Git-sync is enabled and the Daily path is resolved, blocked bootstrap preserves the entry in the local journal. Create the note normally and replay; do not delete that journal or fabricate a template-less note.
- Minimum version: checked by `doctor` (1.12.4+)
- Override binary path: `OBSIDIAN_BIN`
- No guessed `{vault}/Daily/...` fallback is created in Obsidian mode when no safe path or bootstrap is available

### Config File

`~/.agentlog/config.json`:

```json
{
  "vault": "/Users/you/Obsidian",
  "plain": false,
  "codexNotifyRestore": null,
  "englishAsk": {
    "enabled": false,
    "mode": "log-only",
    "maxContextChars": 4000
  }
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `vault` | yes | Absolute path to the Obsidian vault or plain output folder |
| `plain` | no | If true, writes simple `YYYY-MM-DD.md` files without Obsidian section structure |
| `claudeHookInstalled` | no | Marks that AgentLog expects the Claude hook to be installed for doctor/repair checks |
| `codexHookInstalled` | no | Marks that AgentLog expects the Codex hook to be installed for doctor/repair checks |
| `codexNotifyRestore` | no | Legacy metadata for older Codex `notify` installs |
| `englishAsk` | no | Optional hook prompt evaluator config. Disabled unless `englishAsk.enabled` is true |

EnglishAsk evaluates English hook prompts with `codex exec` after the normal Daily Note append. The evaluator receives the current raw prompt plus bounded prior user/model context from the hook transcript when available. If no transcript is available, AgentLog falls back to same-session prompt context from the Daily Note. Results are written under `## EnglishAsk`; evaluator failures and timeouts are fail-soft. `AGENTLOG_ENGLISHASK_EVAL=1` skips evaluator child turns.

## Daily Note Output Format

### Obsidian mode (default)

```markdown
## AgentLog
> 🕐 11:21 — js/agentlog › initialize git

#### 10:53 · js/agentlog
<!-- cwd=/Users/you/work/js/agentlog -->
- - - - [[claude_a1b2c3d4-1111-2222-3333-444455556666]]
- 10:53 start building agentlog
- 11:07 open the spec document
- - - - [[claude_e5f6a7b8-1111-2222-3333-444455556666]]
- 11:21 initialize git
```

### Plain mode (`--plain`)

```markdown
# 2026-03-02
- 10:53 start building agentlog
```


## Git sync mode

`agentlog git-sync install` enables immutable event blocks in the same Daily Note,
a durable local journal, the Git merge driver, and post-merge replay. Install on
every device. `git-sync replay` projects missing events; `git-sync uninstall`
removes only integration and retains captured records. Never delete the journal
as cache, and never replace handwritten conflicts with a blanket union. Existing
legacy notes are preserved. See [Git sync](../../docs/git-sync.md) for the format and guarantees.
