import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { classifyText } from "../prompt-index/classify.js";
import { parseSince, resolveKinds, runIndex } from "../prompt-index/commands.js";
import { claudeRecord, expandPastes, readNewLines, type SourceHomes } from "../prompt-index/readers.js";
import { openDb } from "../prompt-index/sqlite.js";
import { openStore, splitTerms, type PromptStore } from "../prompt-index/store.js";

describe("classifyText", () => {
  it("keeps typed prompts as human with original text", () => {
    expect(classifyText("  블로그 사진\n고쳐봐 ")).toEqual({ kind: "human", text: "블로그 사진\n고쳐봐" });
  });

  it("labels relayed agent traffic and the harness that relayed it", () => {
    expect(classifyText('<paseo-system version="1" kind="agent-message">hi</paseo-system>')).toMatchObject({ kind: "agent", launcher: "paseo" });
    expect(classifyText('<hc from="t17y worker">done</hc>')).toMatchObject({ kind: "agent", launcher: "herdr" });
    expect(classifyText("<task-notification>finished</task-notification>")?.kind).toBe("agent");
    expect(classifyText('<agent-message from="abc">report</agent-message>')?.kind).toBe("agent");
    expect(classifyText("<hc>t1z worker 보고</hc>")).toMatchObject({ kind: "agent", launcher: "herdr" });
  });

  it("marks automation ticks as routine", () => {
    expect(classifyText("<heartbeat>\n  <automation id='x'/>")?.kind).toBe("routine");
    expect(classifyText("[sidekick-tick] /Users/pray/.local/state")?.kind).toBe("routine");
  });

  it("turns Claude slash-command records into the command the user ran", () => {
    expect(classifyText("<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>ship it</command-args>"))
      .toEqual({ kind: "command", text: "/goal ship it" });
    expect(classifyText("/review on my changes")?.kind).toBe("command");
    expect(classifyText("/Users/pray/file.md 열어봐")?.kind).toBe("human");
  });

  it("drops injected context and tool output", () => {
    for (const text of [
      "<local-command-stdout>ok</local-command-stdout>",
      "# AGENTS.md instructions for /repo\n...",
      "<environment_context>cwd</environment_context>",
      "<openbot_saved_memories>x</openbot_saved_memories>",
      "<chat-history-summary>\nCompacted</chat-history-summary>",
      "[Request interrupted by user]",
      "   ",
    ]) expect(classifyText(text)).toBeNull();
  });
});

describe("claudeRecord", () => {
  const base = {
    type: "user",
    uuid: "u1",
    sessionId: "s1",
    cwd: "/work/repo",
    timestamp: "2026-12-04T01:00:00.000Z",
    entrypoint: "cli",
    message: { role: "user", content: "hello world" },
  };

  it("reads a typed prompt and skips system reminders beside it", () => {
    const record = claudeRecord({
      ...base,
      message: { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "real ask" }] },
    }, new Map());
    expect(record).toMatchObject({ engine: "claude", launcher: "terminal", kind: "human", text: "real ask", sourceKey: "u1" });
  });

  it("skips tool results, meta, sidechain and OpenBot sessions", () => {
    expect(claudeRecord({ ...base, message: { role: "user", content: [{ type: "tool_result", content: "x" }] } }, new Map())).toBeNull();
    expect(claudeRecord({ ...base, toolUseResult: {} }, new Map())).toBeNull();
    expect(claudeRecord({ ...base, isMeta: true }, new Map())).toBeNull();
    expect(claudeRecord({ ...base, isSidechain: true }, new Map())).toBeNull();
    expect(claudeRecord({ ...base, entrypoint: "openbot" }, new Map())).toBeNull();
    expect(claudeRecord({ ...base, cwd: "/Users/x/OpenBot/Agents/agent-1" }, new Map())).toBeNull();
  });

  it("labels Paseo sessions, desktop, SDK and peer messages", () => {
    const paseo = new Map([["s1", { agentId: "a1", title: "릴스 편집" }]]);
    expect(claudeRecord({ ...base, entrypoint: "sdk-cli" }, paseo)).toMatchObject({ launcher: "paseo", label: "릴스 편집" });
    expect(claudeRecord({ ...base, entrypoint: "sdk-cli" }, new Map())?.launcher).toBe("sdk");
    expect(claudeRecord({ ...base, entrypoint: "claude-desktop" }, new Map())?.launcher).toBe("desktop");
    expect(claudeRecord({ ...base, origin: { kind: "peer" } }, new Map())?.kind).toBe("agent");
  });
});

describe("helpers", () => {
  it("expands pasted text placeholders from history.jsonl", () => {
    expect(expandPastes("look [Pasted text #1 +3 lines] now", { 1: { id: 1, type: "text", content: "A\nB\nC" } })).toBe("look A\nB\nC now");
    expect(expandPastes("keep [Pasted text #2]", {})).toBe("keep [Pasted text #2]");
  });

  it("splits search terms between trigram FTS and substring LIKE", () => {
    expect(splitTerms(["세션", "블로그", " ", "abc", "ab"])).toEqual({ fts: ["블로그", "abc"], like: ["세션", "ab"] });
  });

  it("parses --since and --kind", () => {
    expect(parseSince("2d", 10 * 86400e3)).toBe(8 * 86400e3);
    expect(parseSince("2026-12-01")).toBe(new Date(2026, 11, 1).getTime());
    expect(() => parseSince("yesterday")).toThrow();
    expect(resolveKinds(undefined)).toEqual(["human", "command"]);
    expect(resolveKinds("all")).toBeUndefined();
    expect(() => resolveKinds("bogus")).toThrow();
  });
});

describe("readNewLines", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "agentlog-lines-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns only complete new lines and resumes from the returned offset", () => {
    const file = join(dir, "a.jsonl");
    writeFileSync(file, '{"a":1}\n{"b":');
    const first = readNewLines(file, 0);
    expect(first.lines).toEqual(['{"a":1}']);
    appendFileSync(file, '2}\n{"c":3}\n');
    const second = readNewLines(file, first.next);
    expect(second.lines).toEqual(['{"b":2}', '{"c":3}']);
    expect(readNewLines(file, second.next).lines).toEqual([]);
  });

  it("starts over when the file was rewritten shorter", () => {
    const file = join(dir, "b.jsonl");
    writeFileSync(file, '{"x":1}\n');
    expect(readNewLines(file, 999).lines).toEqual(['{"x":1}']);
  });
});

describe("runIndex across harnesses", () => {
  let root: string;
  let homes: SourceHomes;
  let store: PromptStore;
  const T = (iso: string) => Date.parse(iso);

  const claudeLine = (over: Record<string, unknown>) => JSON.stringify({
    type: "user", uuid: crypto.randomUUID(), sessionId: "live-1", cwd: "/work/blog", timestamp: "2026-12-04T01:00:00.000Z",
    entrypoint: "cli", message: { role: "user", content: "마루가메우동 이미지 고쳐봐" }, ...over,
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentlog-index-"));
    homes = {
      claudeHome: join(root, "claude"),
      codexHome: join(root, "codex"),
      geminiHome: join(root, "gemini"),
      paseoHome: join(root, "paseo"),
      openbotDb: join(root, "openbot.db"),
    };
    // Claude: one live session, a subagent transcript, and history for an expired session.
    const project = join(homes.claudeHome, "projects", "-work-blog");
    mkdirSync(join(project, "live-1", "subagents"), { recursive: true });
    writeFileSync(join(project, "live-1.jsonl"), [
      claudeLine({}),
      claudeLine({ message: { role: "user", content: [{ type: "tool_result", content: "ls" }] } }),
      claudeLine({ message: { role: "user", content: '<hc from="t1 worker">세션 정리 끝</hc>' }, timestamp: "2026-12-04T01:05:00.000Z" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "ok" } }),
    ].join("\n") + "\n");
    writeFileSync(join(project, "live-1", "subagents", "agent-x.jsonl"), claudeLine({ sessionId: "live-1", message: { role: "user", content: "subagent brief" } }) + "\n");
    writeFileSync(join(project, "paseo-1.jsonl"), claudeLine({ sessionId: "paseo-1", entrypoint: "sdk-cli", message: { role: "user", content: "릴스 썸네일 만들어" } }) + "\n");
    writeFileSync(join(homes.claudeHome, "history.jsonl"), [
      { display: "옛날 명령 [Pasted text #1 +1 lines]", pastedContents: { 1: { content: "붙여넣은 본문" } }, timestamp: T("2026-10-01T00:00:00Z"), project: "/old", sessionId: "expired-1" },
      { display: "마루가메우동 이미지 고쳐봐", timestamp: T("2026-12-04T01:00:00Z"), project: "/work/blog", sessionId: "live-1" },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");

    // Paseo: maps the sdk-cli Claude session and a Codex thread.
    mkdirSync(join(homes.paseoHome, "agents", "-work"), { recursive: true });
    writeFileSync(join(homes.paseoHome, "agents", "-work", "a1.json"), JSON.stringify({ id: "a1", title: "썸네일 작업", persistence: { sessionId: "paseo-1" } }));
    writeFileSync(join(homes.paseoHome, "agents", "-work", "a2.json"), JSON.stringify({ id: "a2", title: "코덱스 리뷰", persistence: { sessionId: "thread-paseo" } }));

    // Codex: thread_history + state DBs.
    mkdirSync(homes.codexHome, { recursive: true });
    const state = openDb(join(homes.codexHome, "state_5.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT, cwd TEXT, originator TEXT, source TEXT, thread_source TEXT)");
    const thread = state.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?)");
    thread.run("thread-tui", "/work/api", "codex-tui", "cli", "user");
    thread.run("thread-paseo", "/work/api", "codex_cli_rs", "vscode", "");
    thread.run("thread-guardian", "/work/api", "codex-tui", '{"subagent":{"other":"guardian"}}', "guardian_review");
    thread.run("thread-openbot", "/x/OpenBot/Agents/a", "openbot", "vscode", "");
    state.close();
    const history = openDb(join(homes.codexHome, "thread_history_1.sqlite"));
    history.exec("CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT, created_at_ms INTEGER, item_json TEXT)");
    const item = history.prepare("INSERT INTO thread_items VALUES (?, 't', ?, ?, ?, ?)");
    const msg = (text: string) => JSON.stringify({ type: "UserMessage", id: "x", content: [{ type: "text", text }] });
    item.run("thread-tui", "i1", "userMessage", T("2026-12-03T10:00:00Z"), msg("kafka 발행 flag on/off"));
    item.run("thread-paseo", "i2", "userMessage", T("2026-12-03T11:00:00Z"), msg("PR 리뷰해"));
    item.run("thread-guardian", "i3", "userMessage", T("2026-12-03T12:00:00Z"), msg("guardian check"));
    item.run("thread-openbot", "i4", "userMessage", T("2026-12-03T12:30:00Z"), msg("<openbot_steer>x"));
    item.run("thread-tui", "i5", "agentMessage", T("2026-12-03T13:00:00Z"), msg("assistant reply"));
    history.close();

    // agy history.
    mkdirSync(join(homes.geminiHome, "antigravity-cli"), { recursive: true });
    writeFileSync(join(homes.geminiHome, "antigravity-cli", "history.jsonl"), [
      { display: "아라곤으로 레퍼런스 조사", timestamp: T("2026-12-02T09:00:00Z"), workspace: "/work/reels", conversationId: "c1" },
      { display: "/model", timestamp: T("2026-12-02T09:01:00Z"), workspace: "/work/reels", conversationId: "c1", type: "slash_command" },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");

    // OpenBot.
    const ob = openDb(homes.openbotDb);
    ob.exec(`CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, author TEXT, item_type TEXT, created_at TEXT, message_json TEXT);
             CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT);
             CREATE TABLE projection_agents (agent_id TEXT, agent_json TEXT);`);
    ob.prepare("INSERT INTO projection_threads VALUES ('th1', 'ag1')").run();
    ob.prepare("INSERT INTO projection_agents VALUES ('ag1', ?)").run(JSON.stringify({ name: "비서관리자", provider: "claude", workspacePath: "/x/OpenBot/Agents/ag1" }));
    const obMsg = ob.prepare("INSERT INTO projection_thread_messages VALUES (?, 'th1', ?, ?, ?, ?)");
    obMsg.run("m1", "user", null, "2026-12-04T02:00:00.000Z", JSON.stringify({ text: "체험단 신청 정리해", source: "user" }));
    obMsg.run("m2", "user", "routine", "2026-12-04T03:00:00.000Z", JSON.stringify({ text: "아침 브리핑", source: "routine" }));
    obMsg.run("m3", "assistant", "final_answer", "2026-12-04T03:01:00.000Z", JSON.stringify({ text: "reply" }));
    obMsg.run("m4", "agent", "agent-exchange", "2026-12-04T03:02:00.000Z", JSON.stringify({ text: "다른 비서 보고" }));
    ob.close();

    store = openStore(join(root, "prompts.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("indexes every harness once, with engine/launcher/kind labels", () => {
    const reports = runIndex(store, { homes });
    expect(reports.every((r) => !r.error)).toBe(true);
    const all = store.search({ terms: [], limit: 100 });
    const summary = all.map((p) => [p.engine, p.launcher, p.kind, p.text]).sort();
    expect(summary).toEqual([
      ["claude", "herdr", "agent", '<hc from="t1 worker">세션 정리 끝</hc>'],
      ["claude", "paseo", "human", "릴스 썸네일 만들어"],
      ["claude", "terminal", "human", "마루가메우동 이미지 고쳐봐"],
      ["claude", "terminal", "human", "옛날 명령 붙여넣은 본문"],
      ["claude", "openbot", "agent", "다른 비서 보고"],
      ["claude", "openbot", "human", "체험단 신청 정리해"],
      ["claude", "openbot", "routine", "아침 브리핑"],
      ["codex", "paseo", "human", "PR 리뷰해"],
      ["codex", "terminal", "human", "kafka 발행 flag on/off"],
      ["gemini", "terminal", "command", "/model"],
      ["gemini", "terminal", "human", "아라곤으로 레퍼런스 조사"],
    ].sort());
    expect(all.find((p) => p.text === "릴스 썸네일 만들어")?.label).toBe("썸네일 작업");
    expect(all.find((p) => p.text === "체험단 신청 정리해")).toMatchObject({ label: "비서관리자", cwd: "/x/OpenBot/Agents/ag1" });
  });

  it("is incremental and picks up appended prompts", () => {
    runIndex(store, { homes });
    expect(runIndex(store, { homes }).reduce((n, r) => n + r.inserted, 0)).toBe(0);
    appendFileSync(join(homes.claudeHome, "projects", "-work-blog", "live-1.jsonl"),
      claudeLine({ message: { role: "user", content: "새 명령 추가" }, timestamp: "2026-12-04T02:00:00.000Z" }) + "\n");
    const reports = runIndex(store, { homes, sources: ["claude"] });
    expect(reports.find((r) => r.source === "claude")?.inserted).toBe(1);
  });

  it("searches with trigram terms, short terms, filters and default kinds", () => {
    runIndex(store, { homes });
    expect(store.search({ terms: ["이미지"], kinds: ["human", "command"] }).map((p) => p.text)).toEqual(["마루가메우동 이미지 고쳐봐"]);
    expect(store.search({ terms: ["세션"], kinds: ["human", "command"] })).toEqual([]);
    expect(store.search({ terms: ["세션"] }).map((p) => p.launcher)).toEqual(["herdr"]);
    expect(store.search({ terms: ["KAFKA", "on"] }).map((p) => p.engine)).toEqual(["codex"]);
    expect(store.search({ terms: [], via: ["paseo"] }).map((p) => p.text).sort()).toEqual(["PR 리뷰해", "릴스 썸네일 만들어"]);
    expect(store.search({ terms: [], via: ["gemini"], kinds: ["command"] }).map((p) => p.text)).toEqual(["/model"]);
    expect(store.search({ terms: [], cwd: "OpenBot", kinds: ["routine"] }).map((p) => p.text)).toEqual(["아침 브리핑"]);
    expect(store.search({ terms: ["100%"] })).toEqual([]);
    const since = Date.parse("2026-12-04T00:00:00Z");
    expect(store.search({ terms: [], sinceMs: since, limit: 100 }).every((p) => p.ts >= since)).toBe(true);
  });

  it("re-labels stored prompts when the classifier version changes, without re-reading or deleting", () => {
    runIndex(store, { homes });
    store.insert({ engine: "codex", launcher: "terminal", kind: "human", sessionId: "old", cwd: "/old", ts: 1, text: "<heartbeat>\n tick", origin: "codex-db", sourceKey: "h1" });
    store.insert({ engine: "claude", launcher: "paseo", kind: "human", sessionId: "old", cwd: "/old", ts: 2, text: "<chat-history-summary>x", origin: "claude-jsonl", sourceKey: "h2" });
    store.insert({ engine: "claude", launcher: "terminal", kind: "agent", sessionId: "old", cwd: "/old", ts: 3, text: "/status", origin: "claude-jsonl", sourceKey: "h3" });
    store.setCursor("classifier-version", "1");
    rmSync(homes.claudeHome, { recursive: true, force: true }); // transcripts expired
    const reports = runIndex(store, { homes });
    expect(reports.find((r) => r.source === "reclassify")?.note).toBe("1 relabelled, 1 hidden");
    const old = store.search({ terms: [], kinds: undefined, limit: 100 }).filter((p) => p.sessionId === "old");
    // peer `/status` keeps its metadata label; the summary is hidden, not deleted
    expect(old.map((p) => [p.text.slice(0, 11), p.kind])).toEqual([["/status", "agent"], ["<heartbeat>", "routine"]]);
    expect(store.search({ terms: ["chat-history"], kinds: ["dropped" as never] })).toHaveLength(1);
    expect(store.search({ terms: ["마루가메"] })).toHaveLength(1); // expired transcript still searchable
    expect(runIndex(store, { homes }).some((r) => r.source === "reclassify")).toBe(false);
  });

  it("keeps Codex prompts whose item ids repeat across threads", () => {
    const history = openDb(join(homes.codexHome, "thread_history_1.sqlite"));
    const msg = (text: string) => JSON.stringify({ type: "UserMessage", content: [{ type: "text", text }] });
    history.prepare("INSERT INTO thread_items VALUES ('thread-tui', 't2', 'i1', 'userMessage', ?, ?)").run(T("2026-12-03T14:00:00Z"), msg("두 번째 턴 같은 item id"));
    history.close();
    runIndex(store, { homes });
    expect(store.search({ terms: [], via: ["codex"], limit: 100 }).map((p) => p.text).sort()).toEqual(["PR 리뷰해", "kafka 발행 flag on/off", "두 번째 턴 같은 item id"].sort());
  });

  it("reads Codex and OpenBot rows inserted late with older timestamps", () => {
    runIndex(store, { homes });
    const history = openDb(join(homes.codexHome, "thread_history_1.sqlite"));
    history.prepare("INSERT INTO thread_items VALUES ('thread-tui', 't9', 'i9', 'userMessage', ?, ?)")
      .run(T("2026-08-01T00:00:00Z"), JSON.stringify({ content: [{ type: "text", text: "8월 백필 명령" }] }));
    history.close();
    const ob = openDb(homes.openbotDb);
    ob.prepare("INSERT INTO projection_thread_messages VALUES ('m9', 'th1', 'user', NULL, '2026-11-01T00:00:00.000Z', ?)").run(JSON.stringify({ text: "늦게 들어온 오픈봇 명령", source: "user" }));
    ob.close();
    runIndex(store, { homes });
    expect(store.search({ terms: ["백필"] })).toHaveLength(1);
    expect(store.search({ terms: ["늦게"] })).toHaveLength(1);
  });

  it("recovers history prompts added after a session was indexed, once its transcript expired", () => {
    runIndex(store, { homes });
    rmSync(join(homes.claudeHome, "projects"), { recursive: true, force: true });
    appendFileSync(join(homes.claudeHome, "history.jsonl"), [
      { display: "마루가메우동 이미지 고쳐봐", timestamp: T("2026-12-04T01:00:02Z"), project: "/work/blog", sessionId: "live-1" },
      { display: "만료 직전 추가 명령 [Pasted text #1]", pastedContents: { 1: { contentHash: "abc123" } }, timestamp: T("2026-12-04T05:00:00Z"), project: "/work/blog", sessionId: "live-1" },
      { display: "paseo 세션 명령", timestamp: T("2026-12-04T05:01:00Z"), project: "/work", sessionId: "paseo-1" },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    mkdirSync(join(homes.claudeHome, "paste-cache"), { recursive: true });
    writeFileSync(join(homes.claudeHome, "paste-cache", "abc123.txt"), "캐시에 남은 붙여넣기");
    runIndex(store, { homes });
    expect(store.search({ terms: ["마루가메"] })).toHaveLength(1); // not duplicated
    expect(store.search({ terms: ["캐시에"] }).map((p) => p.text)).toEqual(["만료 직전 추가 명령 캐시에 남은 붙여넣기"]);
    expect(store.search({ terms: ["paseo 세션"] })[0]).toMatchObject({ launcher: "paseo", label: "썸네일 작업" });
  });

  it("skips Claude history when the transcript scan fails, and survives broken Paseo entries", () => {
    symlinkSync(join(root, "missing"), join(homes.paseoHome, "agents", "broken"));
    writeFileSync(join(homes.claudeHome, "projects", "-work-blog", "bad.jsonl"), claudeLine({ sessionId: "bad" }) + "\n");
    chmodSync(join(homes.claudeHome, "projects", "-work-blog", "bad.jsonl"), 0o000);
    const reports = runIndex(store, { homes });
    chmodSync(join(homes.claudeHome, "projects", "-work-blog", "bad.jsonl"), 0o644);
    expect(reports.find((r) => r.source === "claude")?.error).toBeTruthy();
    expect(reports.find((r) => r.source === "claude-history")?.note).toBe("skipped: claude scan failed");
    expect(store.search({ terms: ["옛날"] })).toHaveLength(0);
    expect(reports.find((r) => r.source === "openbot")?.inserted).toBe(3);
  });

  it("finds a prompt by id prefix", () => {
    runIndex(store, { homes });
    const [hit] = store.search({ terms: ["체험단"] });
    expect(store.find(hit.id.slice(0, 6)).map((p) => p.id)).toContain(hit.id);
  });

  it("keeps indexing other sources when one source is broken", () => {
    writeFileSync(join(homes.codexHome, "thread_history_1.sqlite"), "not a database");
    const reports = runIndex(store, { homes });
    expect(reports.find((r) => r.source === "codex")?.error).toBeTruthy();
    expect(reports.find((r) => r.source === "openbot")?.inserted).toBe(3);
  });
});
