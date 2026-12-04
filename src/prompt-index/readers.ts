/**
 * Readers for each harness's own prompt store. All sources are opened read-only.
 *
 * Paseo, Herdr and OpenBot drive the Claude/Codex/agy CLIs, so their prompts already land
 * in those CLIs' native logs. We read the native logs once and only attach a launcher label
 * (Paseo by session-id join, Herdr by its `<hc from=` relay wrapper). OpenBot keeps clean
 * text in its own database, so OpenBot-launched Claude/Codex sessions are read from there.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "fs";
import { basename, join } from "path";
import { homedir } from "os";
import { classifyText, isInjectedPart, type Engine, type Launcher, type PromptKind } from "./classify.js";
import { openDb, type Db } from "./sqlite.js";
import type { PromptRecord, PromptStore } from "./store.js";

export interface SourceHomes {
  claudeHome: string;
  codexHome: string;
  geminiHome: string;
  paseoHome: string;
  openbotDb: string;
}

export function defaultHomes(home = homedir()): SourceHomes {
  return {
    claudeHome: join(home, ".claude"),
    codexHome: join(home, ".codex"),
    geminiHome: join(home, ".gemini"),
    paseoHome: join(home, ".paseo"),
    openbotDb: join(home, "Library", "Application Support", "OpenBot", "openbot.db"),
  };
}

export interface ReaderResult {
  scanned: number;
  inserted: number;
  note?: string;
}

type Raw = Record<string, unknown>;

export interface PaseoAgent {
  agentId: string;
  title?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function parseJson(text: string): Raw | undefined {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Raw) : undefined;
  } catch {
    return undefined;
  }
}

/** Paseo stores no prompt text, only which native session each agent drives. */
export function loadPaseoAgents(paseoHome: string): Map<string, PaseoAgent> {
  const map = new Map<string, PaseoAgent>();
  const root = join(paseoHome, "agents");
  if (!existsSync(root)) return map;
  for (const dir of readdirSync(root)) {
    const path = join(root, dir);
    let names: string[];
    try {
      if (!statSync(path).isDirectory()) continue;
      names = readdirSync(path);
    } catch {
      continue; // broken link or vanished directory: labels only, never fatal
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let agent: Raw | undefined;
      try {
        agent = parseJson(readFileSync(join(path, name), "utf8"));
      } catch {
        continue;
      }
      if (!agent) continue;
      const info: PaseoAgent = { agentId: str(agent["id"]) ?? basename(name, ".json"), title: str(agent["title"]) };
      for (const holder of [agent["persistence"], agent["runtimeInfo"]]) {
        let sessionId = str((holder as Raw | undefined)?.["sessionId"]);
        if (sessionId?.startsWith("plugin:")) {
          sessionId = str(((parseJson(sessionId.slice("plugin:".length))?.["data"]) as Raw | undefined)?.["sessionId"]);
        }
        if (sessionId) map.set(sessionId, info);
      }
    }
  }
  return map;
}

/** Read complete lines appended after `offset`. Restarts from 0 when the file shrank. */
export function readNewLines(path: string, offset: number): { lines: string[]; next: number } {
  const size = statSync(path).size;
  const start = size < offset ? 0 : offset;
  if (size === start) return { lines: [], next: start };
  const fd = openSync(path, "r");
  const lines: string[] = [];
  try {
    const chunkSize = 16 * 1024 * 1024;
    let carry = Buffer.alloc(0);
    let position = start;
    while (position < size) {
      const buffer = Buffer.alloc(Math.min(chunkSize, size - position));
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      const data = carry.length ? Buffer.concat([carry, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      const lastNewline = data.lastIndexOf(10);
      if (lastNewline < 0) {
        carry = data;
        continue;
      }
      for (const line of data.subarray(0, lastNewline).toString("utf8").split("\n")) lines.push(line);
      carry = data.subarray(lastNewline + 1);
    }
    return { lines: lines.filter(Boolean), next: position - carry.length };
  } finally {
    closeSync(fd);
  }
}

/**
 * Byte-offset cursor that also remembers the file's inode, so a file replaced at the same
 * path (rotation, rewrite) is read again from the start instead of from a stale offset.
 */
export function readFileCursor(store: PromptStore, key: string, path: string): { lines: string[]; commit: () => void; changed: boolean } {
  const ino = String(statSync(path).ino);
  const saved = parseJson(store.getCursor(key) ?? "");
  const offset = saved && String(saved["ino"]) === ino ? Number(saved["offset"]) || 0 : 0;
  const { lines, next } = readNewLines(path, offset);
  return {
    lines,
    changed: next !== offset,
    commit: () => store.setCursor(key, JSON.stringify({ ino, offset: next })),
  };
}

function walkJsonl(root: string, skipDir: (name: string) => boolean): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue; // removed by transcript cleanup between readdir and stat
      }
      if (st.isDirectory()) {
        if (!skipDir(name)) stack.push(path);
      } else if (name.endsWith(".jsonl")) out.push(path);
    }
  }
  return out;
}

/** OpenBot agent workspaces; used only when an old record lacks `entrypoint`. */
function isOpenBotWorkspace(cwd: string): boolean {
  return /[\\/]OpenBot[\\/]Agents[\\/]agent-/.test(cwd);
}

/** Pull the user's own words out of a Claude `message.content`; null for tool results. */
export function claudeUserText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter((p): p is Raw => typeof p === "object" && p !== null);
  if (parts.some((p) => p["type"] === "tool_result")) return null;
  const texts = parts
    .filter((p) => p["type"] === "text" && typeof p["text"] === "string")
    .map((p) => p["text"] as string)
    .filter((t) => !isInjectedPart(t));
  return texts.length ? texts.join("\n") : null;
}

export function claudeRecord(line: Raw, paseo: Map<string, PaseoAgent>): PromptRecord | null {
  if (line["type"] !== "user") return null;
  if (line["isMeta"] === true || line["isCompactSummary"] === true || line["isSidechain"] === true) return null;
  if (line["toolUseResult"] !== undefined) return null;
  const message = line["message"] as Raw | undefined;
  if (message?.["role"] !== "user") return null;
  const raw = claudeUserText(message["content"]);
  if (!raw) return null;
  const entrypoint = str(line["entrypoint"]);
  const cwd = str(line["cwd"]) ?? "";
  if (entrypoint === "openbot" || isOpenBotWorkspace(cwd)) return null;
  const classified = classifyText(raw);
  if (!classified) return null;
  const ts = Date.parse(String(line["timestamp"]));
  if (Number.isNaN(ts)) return null;
  const sessionId = str(line["sessionId"]) ?? "";
  const pa = paseo.get(sessionId);

  let kind: PromptKind = classified.kind;
  const originKind = str((line["origin"] as Raw | undefined)?.["kind"]);
  if (originKind === "task-notification" || originKind === "peer" || line["promptSource"] === "system") kind = "agent";

  let launcher: Launcher = "terminal";
  if (classified.launcher) launcher = classified.launcher;
  else if (pa) launcher = "paseo";
  else if (entrypoint === "claude-desktop") launcher = "desktop";
  else if (entrypoint === "sdk-cli" || entrypoint === "sdk-ts" || entrypoint === "sdk-py") launcher = "sdk";

  return {
    engine: "claude",
    launcher,
    kind,
    sessionId,
    cwd,
    label: pa?.title,
    ts,
    text: classified.text,
    origin: "claude-jsonl",
    sourceKey: str(line["uuid"]),
  };
}

export function indexClaudeSessions(store: PromptStore, homes: SourceHomes, paseo: Map<string, PaseoAgent>): ReaderResult & { sessions: Set<string> } {
  const files = walkJsonl(join(homes.claudeHome, "projects"), (name) => name === "subagents");
  const sessions = new Set<string>();
  let scanned = 0;
  let inserted = 0;
  for (const file of files) {
    sessions.add(basename(file, ".jsonl"));
    let cursor: ReturnType<typeof readFileCursor>;
    try {
      cursor = readFileCursor(store, `claude-jsonl:${file}`, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // expired mid-scan
      throw error;
    }
    const { lines } = cursor;
    if (!cursor.changed) continue;
    scanned++;
    for (const text of lines) {
      if (!text.includes('"type":"user"')) continue;
      const line = parseJson(text);
      if (!line) continue;
      const sessionId = str(line["sessionId"]);
      if (sessionId) sessions.add(sessionId);
      const record = claudeRecord(line, paseo);
      if (record && store.insert(record)) inserted++;
    }
    cursor.commit();
  }
  return { scanned, inserted, sessions };
}

/**
 * Replace `[Pasted text #N +M lines]` placeholders with the pasted content: inline `content`,
 * or `~/.claude/paste-cache/<contentHash>.txt` when only the hash was kept.
 */
export function expandPastes(display: string, pasted: unknown, pasteCacheDir?: string): string {
  if (!pasted || typeof pasted !== "object") return display;
  return display.replace(/\[Pasted text #(\d+)[^\]]*\]/g, (match, n: string) => {
    const entry = (pasted as Record<string, Raw>)[n];
    if (typeof entry?.["content"] === "string") return entry["content"] as string;
    const hash = str(entry?.["contentHash"]);
    if (hash && pasteCacheDir && /^[\w-]+$/.test(hash)) {
      try {
        return readFileSync(join(pasteCacheDir, `${hash}.txt`), "utf8");
      } catch {
        return match;
      }
    }
    return match;
  });
}

/**
 * `~/.claude/history.jsonl` outlives session files (they expire after ~30 days).
 * A prompt is taken from it only when its session has no transcript on disk now and the
 * prompt itself was not already indexed from that transcript earlier.
 */
export function indexClaudeHistory(store: PromptStore, homes: SourceHomes, liveSessions: Set<string>, paseo: Map<string, PaseoAgent> = new Map()): ReaderResult {
  const file = join(homes.claudeHome, "history.jsonl");
  if (!existsSync(file)) return { scanned: 0, inserted: 0, note: "no history.jsonl" };
  const cursor = readFileCursor(store, "claude-history", file);
  const { lines } = cursor;
  const pasteCache = join(homes.claudeHome, "paste-cache");
  let inserted = 0;
  for (const text of lines) {
    const line = parseJson(text);
    const sessionId = str(line?.["sessionId"]);
    const display = str(line?.["display"]);
    const ts = Number(line?.["timestamp"]);
    if (!line || !sessionId || !display || !Number.isFinite(ts)) continue;
    if (liveSessions.has(sessionId)) continue; // the transcript is authoritative and was just read
    const cwd = str(line["project"]) ?? "";
    if (isOpenBotWorkspace(cwd)) continue;
    const classified = classifyText(expandPastes(display, line["pastedContents"], pasteCache));
    if (!classified) continue;
    if (store.hasNearbyPrompt("claude", sessionId, "claude-jsonl", ts, classified.text)) continue;
    const pa = paseo.get(sessionId);
    const record: PromptRecord = {
      engine: "claude",
      launcher: classified.launcher ?? (pa ? "paseo" : "terminal"),
      kind: classified.kind,
      sessionId,
      cwd,
      label: pa?.title,
      ts,
      text: classified.text,
      origin: "claude-history",
      sourceKey: `${sessionId}:${ts}`,
    };
    if (store.insert(record)) inserted++;
  }
  cursor.commit();
  return { scanned: lines.length, inserted };
}

/**
 * Resume point for a source table by rowid, not timestamp: rows can be inserted late with an
 * older timestamp (backfills, delayed writes) and must still be read. When the table was
 * rebuilt and its rowids shrank, read it again from the start and rely on id dedupe.
 */
function rowidCursor(store: PromptStore, db: Db, table: string, key: string): number {
  const since = Number(store.getCursor(key) ?? 0) || 0;
  const max = Number(db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM ${table}`).get()?.["m"] ?? 0);
  return max < since ? 0 : since;
}

interface CodexThread {
  cwd: string;
  originator: string;
  source: string;
  threadSource: string;
}

function codexLauncher(thread: CodexThread | undefined, paseoHit: boolean): Launcher {
  if (paseoHit) return "paseo";
  switch (thread?.originator) {
    case "Codex Desktop": return "desktop";
    case "codex_cli_rs":
    case "codex_exec":
    case "codex_sdk_ts": return "sdk";
    default: return "terminal";
  }
}

/** Codex mirrors every user turn into `thread_history_1.sqlite`, so no rollout decompression is needed. */
export function indexCodex(store: PromptStore, homes: SourceHomes, paseo: Map<string, PaseoAgent>): ReaderResult {
  const historyPath = join(homes.codexHome, "thread_history_1.sqlite");
  const statePath = join(homes.codexHome, "state_5.sqlite");
  if (!existsSync(historyPath)) return { scanned: 0, inserted: 0, note: "no thread_history_1.sqlite" };

  const threads = new Map<string, CodexThread>();
  if (existsSync(statePath)) {
    const state = openDb(statePath, { readonly: true });
    try {
      for (const row of state.prepare("SELECT id, cwd, originator, source, thread_source FROM threads").all()) {
        threads.set(String(row["id"]), {
          cwd: String(row["cwd"] ?? ""),
          originator: String(row["originator"] ?? ""),
          source: String(row["source"] ?? ""),
          threadSource: String(row["thread_source"] ?? ""),
        });
      }
    } finally {
      state.close();
    }
  }

  const key = "codex-rowid";
  const history = openDb(historyPath, { readonly: true });
  let scanned = 0;
  let inserted = 0;
  let since = 0;
  let maxSeen = 0;
  try {
    since = rowidCursor(store, history, "thread_items", key);
    maxSeen = since;
    const rows = history.prepare(
      "SELECT rowid AS rid, thread_id, turn_id, item_id, created_at_ms, item_json FROM thread_items WHERE rowid > ? AND item_type = 'userMessage' ORDER BY rowid"
    ).all(since);
    for (const row of rows) {
      scanned++;
      maxSeen = Math.max(maxSeen, Number(row["rid"]));
      const ts = Number(row["created_at_ms"]);
      const threadId = String(row["thread_id"]);
      const thread = threads.get(threadId);
      if (thread) {
        if (thread.originator === "openbot") continue;
        if (thread.threadSource === "guardian_review" || thread.threadSource === "subagent") continue;
        if (thread.source.startsWith("{") && thread.source.includes("subagent")) continue;
      }
      const item = parseJson(String(row["item_json"]));
      const content = Array.isArray(item?.["content"]) ? (item!["content"] as Raw[]) : [];
      const raw = content
        .filter((p) => p["type"] === "text" && typeof p["text"] === "string")
        .map((p) => p["text"] as string)
        .join("\n");
      const classified = classifyText(raw);
      if (!classified) continue;
      const pa = paseo.get(threadId);
      const record: PromptRecord = {
        engine: "codex",
        launcher: classified.launcher ?? codexLauncher(thread, pa !== undefined),
        kind: thread?.threadSource === "automation" && classified.kind === "human" ? "routine" : classified.kind,
        sessionId: threadId,
        cwd: thread?.cwd ?? "",
        label: pa?.title,
        ts,
        text: classified.text,
        origin: "codex-db",
        // item ids restart per thread ("item-1"); the source primary key is all three.
        sourceKey: `${row["thread_id"]}:${row["turn_id"]}:${row["item_id"]}`,
      };
      if (store.insert(record)) inserted++;
    }
  } finally {
    history.close();
  }
  store.setCursor(key, String(maxSeen));
  return { scanned, inserted };
}

/** agy (Antigravity CLI) appends each typed prompt to its own history.jsonl. */
export function indexGemini(store: PromptStore, homes: SourceHomes, paseo: Map<string, PaseoAgent>): ReaderResult {
  const file = join(homes.geminiHome, "antigravity-cli", "history.jsonl");
  if (!existsSync(file)) return { scanned: 0, inserted: 0, note: "no antigravity-cli/history.jsonl" };
  const cursor = readFileCursor(store, "gemini-history", file);
  const { lines } = cursor;
  let inserted = 0;
  for (const text of lines) {
    const line = parseJson(text);
    const display = str(line?.["display"]);
    const ts = Number(line?.["timestamp"]);
    if (!line || !display || !Number.isFinite(ts)) continue;
    const classified = classifyText(display);
    if (!classified) continue;
    const sessionId = str(line["conversationId"]) ?? "";
    const pa = paseo.get(sessionId);
    const record: PromptRecord = {
      engine: "gemini",
      launcher: classified.launcher ?? (pa ? "paseo" : "terminal"),
      kind: line["type"] === "slash_command" ? "command" : classified.kind,
      sessionId,
      cwd: str(line["workspace"]) ?? "",
      label: pa?.title,
      ts,
      text: classified.text,
      origin: "gemini-history",
      sourceKey: `${sessionId}:${ts}:${display.length}`,
    };
    if (store.insert(record)) inserted++;
  }
  cursor.commit();
  return { scanned: lines.length, inserted };
}

function openbotEngine(provider: string | undefined): Engine {
  if (provider === "codex") return "codex";
  if (provider === "antigravity" || provider === "gemini" || provider === "agy") return "gemini";
  return "claude";
}

/** OpenBot keeps every chat turn with clean text, author and agent name. */
export function indexOpenBot(store: PromptStore, homes: SourceHomes): ReaderResult {
  if (!existsSync(homes.openbotDb)) return { scanned: 0, inserted: 0, note: "no openbot.db" };
  const key = "openbot-rowid";
  const db = openDb(homes.openbotDb, { readonly: true });
  let scanned = 0;
  let inserted = 0;
  let maxSeen = 0;
  try {
    const since = rowidCursor(store, db, "projection_thread_messages", key);
    maxSeen = since;
    const rows = db.prepare(
      `SELECT m.rowid AS rid, m.message_id, m.thread_id, m.author, m.item_type, m.created_at, m.message_json, a.agent_json
       FROM projection_thread_messages m
       LEFT JOIN projection_threads t ON t.thread_id = m.thread_id
       LEFT JOIN projection_agents a ON a.agent_id = t.agent_id
       WHERE (m.author = 'user' OR (m.author = 'agent' AND m.item_type = 'agent-exchange'))
         AND m.rowid > ?
       ORDER BY m.rowid`
    ).all(since);
    for (const row of rows) {
      scanned++;
      maxSeen = Math.max(maxSeen, Number(row["rid"]));
      const createdAt = String(row["created_at"]);
      const message = parseJson(String(row["message_json"]));
      const text = str(message?.["text"]);
      if (!message || !text) continue;
      const itemType = str(row["item_type"]);
      if (itemType === "agent_welcome") continue;
      let kind: PromptKind = "human";
      if (row["author"] === "agent") kind = "agent";
      else if (message["source"] === "routine" || itemType === "routine") kind = "routine";
      const agent = parseJson(String(row["agent_json"] ?? ""));
      const ts = Date.parse(str(message["createdAt"]) ?? createdAt);
      if (Number.isNaN(ts)) continue;
      const record: PromptRecord = {
        engine: openbotEngine(str(agent?.["provider"])),
        launcher: "openbot",
        kind,
        sessionId: String(row["thread_id"]),
        cwd: str(agent?.["workspacePath"]) ?? "",
        label: str(agent?.["name"]),
        ts,
        text: text.trim(),
        origin: "openbot-db",
        sourceKey: String(row["message_id"]),
      };
      if (store.insert(record)) inserted++;
    }
  } finally {
    db.close();
  }
  store.setCursor(key, String(maxSeen));
  return { scanned, inserted };
}
