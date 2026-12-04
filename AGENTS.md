# AgentLog — Agent Guide

AgentLog captures Claude Code prompts and Codex CLI turn inputs, then appends them to the Obsidian Daily Note for today, grouped by project directory and session.

## Development

이 저장소에서 AgentLog 자체를 개발할 때의 규칙.

### Spec

핵심 스펙 문서: `~/Obsidian/2026/agentlog/agentlog.md`
MVP 스펙: `~/Obsidian/2026/agentlog/agentlog-mvp.md`

### Project Structure

```
src/
  cli.ts              # 진입점: init / detect / doctor / open / uninstall / hook
  hook.ts             # Claude Code UserPromptSubmit hook (핵심)
  note-writer.ts      # Daily Note append 로직
  config.ts           # ~/.agentlog/config.json 관리
  detect.ts           # Obsidian vault 자동 탐지
  claude-settings.ts  # .claude/settings.json hook 등록/해제
  obsidian-cli.ts     # Obsidian CLI 연동 (daily note 경로)
  types.ts            # 공용 타입
  schema/             # zod 스키마
  prompt-index/       # 하네스 원본 로그 → ~/.agentlog/prompts.db 인덱스와 search/show/index 명령
  __tests__/          # 단위 테스트

docs/
  metrics/            # 생산성 지표 (baseline + weekly snapshots)
  cc/                 # Claude Code hook 연동 문서
  obsidian/           # Obsidian CLI 연동 문서
```

### Dev Commands

```bash
bun run dev           # 로컬 실행
bun test              # 테스트
bun run typecheck     # 타입 체크
bun run build         # dist/ 빌드
```

### Key Conventions

- 런타임: Bun (primary), Node.js 18+ (fallback)
- Daily Note 경로는 `.obsidian/daily-notes.json`을 우선 읽고, 필요 시 Obsidian CLI로 fallback
- `[agentlog]` 태그 라인만 관리, 수기 라인은 절대 건드리지 않음
- config: `~/.agentlog/config.json`

### Metrics Tracking

생산성 지표는 `docs/metrics/`에서 관리한다 (수기 markdown, 외부 서비스 없음).

- baseline 먼저 측정 → `docs/metrics/baseline/2026-03-baseline.md`
- 이후 매주 → `docs/metrics/weekly/2026-W__.md`
- README에 최신 수치 3줄 반영

지표 정의: `~/Obsidian/2026/agentlog/2026-03-06-agentlog-github-native-metrics-plan.md`

### Development Workflow

작업 순서: **Issue 발행 → feature 브랜치 → 작업/커밋 → Push → PR (base: develop)**

상세: `WORKFLOW.md` 참조

```bash
# 1. 이슈 발행
gh issue create --title "fix: ..." --label "bug"

# 2. 브랜치 (develop 기준)
git checkout -b fix/{issue}-{desc}

# 3. 검증 후 커밋
bun run typecheck && bun test
git commit -m "fix: ... (closes #N)"

# 4. Push → PR
git push -u origin fix/{issue}-{desc}
gh pr create --base develop --title "fix: ... (closes #N)"
```

### TODO

- [ ] `agentlog daily` 명령어 추가: `~/.agentlog/sessions/{날짜}.jsonl` 라인 수(prompts_captured)를 읽어 `docs/metrics/weekly/{week}.md`에 기록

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

### `agentlog search [terms...] [--via <names>] [--kind <kinds>|all] [--cwd <text>] [--since <when>] [--limit n] [--full] [--no-index] [--format text|json]`

Searches the full text of past prompts. Before searching it runs the same incremental index as `agentlog index` (skip with `--no-index`). All terms must appear; terms of three or more characters use the FTS5 trigram index, shorter ones (common in Korean) use substring match.

- `--via` matches engine (`claude`, `codex`, `gemini`) or launcher (`terminal`, `paseo`, `herdr`, `openbot`, `desktop`, `sdk`).
- `--kind` defaults to `human,command`; `agent` (relayed by Paseo/Herdr/OpenBot or subagent notices) and `routine` (heartbeats, OpenBot routines) need `--kind all` or an explicit kind.
- JSON output: `{ "status": "success", "data": [{ id, engine, launcher, kind, sessionId, cwd, label, ts, text, origin }] }`.

### `agentlog show <id> [--format text|json]`

Prints one prompt in full. `id` may be a unique prefix. Exits 1 when no prompt or more than one prompt matches.

### `agentlog index [--source claude,codex,gemini,openbot] [--format text|json]`

Reads each harness's own store read-only and appends new prompts to `~/.agentlog/prompts.db` (`AGENTLOG_PROMPTS_DB` overrides). Claude/agy JSONL files are read from a saved byte offset (with the file's inode, so a replaced file is re-read), Codex and OpenBot from the source table's rowid — not a timestamp, because rows arrive late with older timestamps. Codex ids use `thread_id:turn_id:item_id` (item ids restart per thread). Paseo is not a source: its prompts are already in the Claude/Codex/agy logs and are labelled by joining `~/.paseo/agents/**/*.json` session ids. Herdr is labelled from its `<hc …>` relay wrapper. OpenBot-launched Claude/Codex sessions are skipped in favour of `openbot.db`.

The database is the only copy of prompts whose Claude transcripts have expired, so text rule changes bump `CLASSIFIER_VERSION` and re-label rows still marked `human` instead of rebuilding from sources; rows a new rule treats as noise become `dropped` (hidden), never deleted. `uninstall` keeps the file.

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

### `agentlog hook` (internal)

Invoked automatically by Claude Code or Codex on `UserPromptSubmit`. Do not call directly.

Reads JSON from stdin, extracts prompt and cwd, and appends an entry to the Daily Note. Use `agentlog hook --source codex` for Codex hook registration. Fails silently — never interrupts the host agent.

### `agentlog codex-notify` (legacy internal)

Legacy handler for older Codex `notify` installs on `agent-turn-complete`. Do not use for new Codex installs.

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
| `doctor` exits 1, all checks pass for ⚠️ only | Warnings are non-fatal; only ❌ errors block completion |
| Codex hook is still registered after `uninstall` | `agentlog uninstall --all -y` |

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
legacy notes are preserved. See `docs/git-sync.md` for the format and guarantees.
