# AgentLog — Hook Integration Guide

## Overview

AgentLog uses the Claude Code `UserPromptSubmit` hook to capture every prompt
you type in Claude Code and append it to your Obsidian Daily Note.

---

## Hook Input Format (Source of Truth)

When Claude Code fires the `UserPromptSubmit` hook, it sends a JSON object via
**stdin**. The canonical shape is:

```json
{
  "hook_event_name": "UserPromptSubmit",
  "session_id": "abc-123",
  "cwd": "/path/to/working/dir",
  "prompt": "user prompt text",
  "message": { "content": "user prompt text" },
  "parts": [{ "type": "text", "text": "user prompt text" }]
}
```

### Required Fields

| Field            | Type   | Description                           |
|------------------|--------|---------------------------------------|
| `hook_event_name`| string | Always `"UserPromptSubmit"`           |
| `session_id`     | string | Unique Claude Code session identifier |
| `cwd`            | string | Working directory of the Claude session |

### Prompt Extraction (priority order)

AgentLog extracts the user prompt using this fallback chain:

1. `input.prompt` — direct string field (preferred)
2. `input.message.content` — nested message object
3. `input.parts[0].text` — first text part in parts array

If none of these yield a non-empty string, the hook exits silently (no write).

### Type Definitions

See [`src/schema/hook-input.ts`](../src/schema/hook-input.ts) for the full
TypeScript interface and `parseHookInput()` runtime validator.

---

## Hook Registration

After running `npx agentlog init <vault>`, the hook is registered in
`~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "/Users/you/.bun/bin/bun /Users/you/.bun/install/global/node_modules/@albireo3754/agentlog/src/cli.ts hook"
          }
        ]
      }
    ]
  }
}
```

The `matcher` is an empty string to match all prompts regardless of content.
Claude Code validates this field as a string; stale object matcher entries are
not compatible with current Claude Code settings validation. Re-running
`agentlog init` replaces AgentLog-owned stale hook entries with the canonical
`"matcher": ""` entry, and `agentlog doctor` reports unsupported hook shapes.

The command pins the runtime and the entry file by absolute path. Claude Code
runs hooks through `/bin/sh` with the PATH of whatever launched the session, and
the `agentlog` bin is a `#!/usr/bin/env bun` script, so a bare `agentlog hook`
(or an absolute path to the bin) fails with `agentlog: command not found` or
`env: bun: No such file or directory` when `~/.bun/bin` is not on that PATH.
Older installs that registered the bare command are reported by
`agentlog doctor` as depending on PATH; re-running `agentlog init` replaces the
entry in place.

---

## Daily Note Format

AgentLog resolves the Daily Note path from `.obsidian/daily-notes.json` first,
then `obsidian daily:path` when the vault settings are unavailable or
unsupported.

If the Daily Note is missing in Obsidian mode, AgentLog runs `obsidian daily`
first and only appends after the file exists. This lets Obsidian create the note
and apply the user's Daily Notes template. AgentLog does not create a guessed
`{vault}/Daily/...` fallback file in Obsidian mode when no safe path or
bootstrap is available.

Entries are merged into an `## AgentLog` section:

```markdown
## AgentLog
> 🕐 11:07 — js/agentlog › 스펙 문서 열어봐

#### 10:53 · js/agentlog
<!-- cwd=/Users/you/work/js/agentlog -->
- - - - [[claude_abc12345-def6-7890-abcd-ef1234567890]]
- 10:53 agentlog 개발을 위해서 작업 진행
- 11:07 스펙 문서 열어봐
```

### `--plain` mode

With `--plain` flag during init, writes directly to `{dir}/{YYYY-MM-DD}.md`:

```markdown
- 10:53 agentlog 개발을 위해서 작업 진행
```

---

## Error Handling

The hook script is designed to **fail silently** — Claude Code must not be
interrupted by logging errors. All errors are written to stderr only.

Exit codes:
- `0` — success or silent skip (no config, empty prompt)
- `1` — unexpected fatal error (also silent to Claude Code user)
