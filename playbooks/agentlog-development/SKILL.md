---
name: agentlog-development
description: Locate AgentLog source files, run a local build or update baseline and weekly metrics.
---

# AgentLog development

Follow [the repository workflow](../../WORKFLOW.md) for changes. Paths below are relative to the repository root.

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

### Metrics Tracking

생산성 지표는 `docs/metrics/`에서 관리한다 (수기 markdown, 외부 서비스 없음).

- baseline 먼저 측정 → `docs/metrics/baseline/2026-03-baseline.md`
- 이후 매주 → `docs/metrics/weekly/2026-W__.md`
- README에 최신 수치 3줄 반영

지표 정의: `~/Obsidian/2026/agentlog/2026-03-06-agentlog-github-native-metrics-plan.md`

### TODO

- [ ] `agentlog daily` 명령어 추가: `~/.agentlog/sessions/{날짜}.jsonl` 라인 수(prompts_captured)를 읽어 `docs/metrics/weekly/{week}.md`에 기록
