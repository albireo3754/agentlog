import { homedir } from "os";
import { CLASSIFIER_VERSION, KINDS, type PromptKind } from "./classify.js";
import {
  defaultHomes,
  indexClaudeHistory,
  indexClaudeSessions,
  indexCodex,
  indexGemini,
  indexOpenBot,
  loadPaseoAgents,
  type PaseoAgent,
  type ReaderResult,
  type SourceHomes,
} from "./readers.js";
import { transaction } from "./sqlite.js";
import { openStore, type PromptStore, type StoredPrompt } from "./store.js";

export const INDEX_SOURCES = ["claude", "codex", "gemini", "openbot"] as const;
export type IndexSource = (typeof INDEX_SOURCES)[number];

export interface SourceReport extends ReaderResult {
  source: string;
  error?: string;
}

export function runIndex(store: PromptStore, options: { sources?: IndexSource[]; homes?: SourceHomes } = {}): SourceReport[] {
  const homes = options.homes ?? defaultHomes();
  const sources = new Set(options.sources?.length ? options.sources : INDEX_SOURCES);
  const reports: SourceReport[] = [];
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const run = (source: string, action: () => ReaderResult): boolean => {
    try {
      reports.push({ source, ...transaction(store.db, action) });
      return true;
    } catch (error) {
      reports.push({ source, scanned: 0, inserted: 0, error: errorText(error) });
      return false;
    }
  };

  if (store.getCursor("classifier-version") !== String(CLASSIFIER_VERSION)) {
    run("reclassify", () => {
      const result = store.reclassify();
      store.setCursor("classifier-version", String(CLASSIFIER_VERSION));
      return { scanned: result.updated + result.hidden, inserted: 0, note: `${result.updated} relabelled, ${result.hidden} hidden` };
    });
  }

  let paseo = new Map<string, PaseoAgent>();
  try {
    paseo = loadPaseoAgents(homes.paseoHome);
  } catch (error) {
    reports.push({ source: "paseo-labels", scanned: 0, inserted: 0, note: `skipped: ${errorText(error)}` });
  }

  if (sources.has("claude")) {
    let live = new Set<string>();
    const ok = run("claude", () => {
      const result = indexClaudeSessions(store, homes, paseo);
      live = result.sessions;
      return { scanned: result.scanned, inserted: result.inserted };
    });
    // Without the list of live transcripts, history would duplicate their prompts.
    if (ok) run("claude-history", () => indexClaudeHistory(store, homes, live, paseo));
    else reports.push({ source: "claude-history", scanned: 0, inserted: 0, note: "skipped: claude scan failed" });
  }
  if (sources.has("codex")) run("codex", () => indexCodex(store, homes, paseo));
  if (sources.has("gemini")) run("gemini", () => indexGemini(store, homes, paseo));
  if (sources.has("openbot")) run("openbot", () => indexOpenBot(store, homes));
  return reports;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function formatLocal(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "7d", "12h", "2w" relative to now, or a local "YYYY-MM-DD". */
export function parseSince(value: string, now = Date.now()): number {
  const relative = value.match(/^(\d+)([hdw])$/);
  if (relative) {
    const unit = { h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[relative[2] as "h" | "d" | "w"];
    return now - Number(relative[1]) * unit;
  }
  const date = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (date) return new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime();
  throw new Error(`--since must look like 7d, 12h, 2w or YYYY-MM-DD (got ${value})`);
}

function shortPath(cwd: string): string {
  const home = homedir();
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s*\n+\s*/g, " ⏎ ").replace(/\s{2,}/g, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
}

function header(p: StoredPrompt): string {
  const where = p.kind === "human" ? `${p.engine}·${p.launcher}` : `${p.engine}·${p.launcher} ${p.kind}`;
  const label = p.label ? `  「${oneLine(p.label, 40)}」` : "";
  return `${p.id}  ${formatLocal(p.ts)}  ${where}  ${shortPath(p.cwd)}${label}`;
}

export function renderPrompt(p: StoredPrompt, full: boolean): string {
  return full ? `${header(p)}\n${p.text}\n` : `${header(p)}\n  ${oneLine(p.text, 200)}`;
}

export function renderShow(p: StoredPrompt): string {
  return [
    `id:       ${p.id}`,
    `time:     ${formatLocal(p.ts)}`,
    `engine:   ${p.engine}`,
    `launcher: ${p.launcher}`,
    `kind:     ${p.kind}`,
    `cwd:      ${p.cwd}`,
    `session:  ${p.sessionId}`,
    ...(p.label ? [`label:    ${p.label}`] : []),
    `origin:   ${p.origin}`,
    "",
    p.text,
  ].join("\n");
}

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
}

export interface IndexCommandOptions {
  source?: string;
  format: string;
}

export function cmdIndex(opts: IndexCommandOptions): void {
  const sources = splitList(opts.source) as IndexSource[];
  const unknown = sources.filter((s) => !INDEX_SOURCES.includes(s));
  if (unknown.length) throw new Error(`Unknown source: ${unknown.join(", ")} (use ${INDEX_SOURCES.join(", ")})`);
  const store = openStore();
  try {
    const reports = runIndex(store, { sources });
    const stats = store.stats();
    const failed = reports.some((r) => r.error);
    if (failed) process.exitCode = 1;
    if (opts.format === "json") {
      console.log(JSON.stringify({ status: failed ? "partial" : "success", data: { sources: reports, totals: stats } }));
      return;
    }
    for (const r of reports) {
      const extra = r.error ? `  error: ${r.error}` : r.note ? `  (${r.note})` : "";
      console.log(`${r.source.padEnd(15)} scanned ${String(r.scanned).padStart(6)}  new ${String(r.inserted).padStart(6)}${extra}`);
    }
    const total = stats.reduce((sum, s) => sum + s.count, 0);
    console.log(`\n${total} prompts indexed`);
    for (const s of stats) {
      console.log(`  ${`${s.engine}·${s.launcher}`.padEnd(18)} ${s.kind.padEnd(8)} ${String(s.count).padStart(6)}  ${formatLocal(s.first).slice(0, 10)} → ${formatLocal(s.last).slice(0, 10)}`);
    }
  } finally {
    store.close();
  }
}

export interface SearchCommandOptions {
  via?: string;
  kind?: string;
  cwd?: string;
  since?: string;
  limit: string;
  full: boolean;
  index: boolean;
  format: string;
}

export function resolveKinds(value: string | undefined): PromptKind[] | undefined {
  if (value === "all") return undefined;
  const kinds = splitList(value ?? "human,command") as PromptKind[];
  const unknown = kinds.filter((k) => !KINDS.includes(k));
  if (unknown.length) throw new Error(`Unknown kind: ${unknown.join(", ")} (use ${KINDS.join(", ")} or all)`);
  return kinds;
}

export function cmdSearch(terms: string[], opts: SearchCommandOptions): void {
  const limit = Number(opts.limit);
  if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
  const kinds = resolveKinds(opts.kind);
  const sinceMs = opts.since ? parseSince(opts.since) : undefined;
  const store = openStore();
  try {
    const reports = opts.index ? runIndex(store) : [];
    const results = store.search({ terms, via: splitList(opts.via), kinds, cwd: opts.cwd, sinceMs, limit });
    const warnings = reports.filter((r) => r.error).map((r) => `${r.source} index failed: ${r.error}`);
    if (opts.format === "json") {
      console.log(JSON.stringify({ status: "success", data: results, ...(warnings.length ? { warnings } : {}) }));
      return;
    }
    for (const warning of warnings) console.error(`warning: ${warning}`);
    if (results.length === 0) {
      console.log("No matching prompts.");
      return;
    }
    console.log(results.map((p) => renderPrompt(p, opts.full)).join("\n"));
  } finally {
    store.close();
  }
}

export function cmdShow(id: string, opts: { format: string }): void {
  const store = openStore();
  try {
    const matches = store.find(id);
    if (matches.length !== 1) {
      const error = matches.length === 0 ? `No prompt with id ${id}` : `Ambiguous id ${id}: ${matches.map((m) => m.id).join(", ")}`;
      if (opts.format === "json") console.log(JSON.stringify({ status: "error", error }));
      else console.error(error);
      process.exitCode = 1;
      return;
    }
    if (opts.format === "json") console.log(JSON.stringify({ status: "success", data: matches[0] }));
    else console.log(renderShow(matches[0]));
  } finally {
    store.close();
  }
}
