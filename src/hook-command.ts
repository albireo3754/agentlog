/**
 * Builds and recognizes the command AgentLog registers as the Claude Code
 * UserPromptSubmit hook.
 *
 * Claude Code runs hook commands through /bin/sh with the PATH of the process
 * that launched it. The `agentlog` bin is a `#!/usr/bin/env bun` script that
 * usually lives in ~/.bun/bin, so a bare `agentlog hook` (or even an absolute
 * path to the bin) fails with "command not found" in sessions started by
 * launchers that do not put ~/.bun/bin on PATH. Registering the runtime and the
 * entry file by absolute path removes that dependency.
 */

import { existsSync, realpathSync } from "fs";
import { basename, join } from "path";
import { resolvePackageRoot } from "./version-info.js";

export const BARE_CLAUDE_HOOK_COMMAND = "agentlog hook";

export interface ClaudeHookCommandOptions {
  /** Runtime executing AgentLog. Defaults to process.execPath. */
  execPath?: string;
  /** AgentLog package root. Defaults to the root of the running package. */
  packageRoot?: string;
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isBunRuntime(execPath: string): boolean {
  return /^bun(?:\.exe)?$/i.test(basename(execPath));
}

/** Returns the runtime + entry pair to pin, or null when nothing runnable is found. */
export function resolveHookEntry(options: ClaudeHookCommandOptions = {}): { runtime: string; entry: string } | null {
  const runtime = options.execPath ?? process.execPath;
  const root = options.packageRoot ?? resolvePackageRoot();
  // Bun runs the TypeScript sources directly; Node needs the bundled build.
  const candidates = isBunRuntime(runtime) ? ["src/cli.ts", "dist/cli.js"] : ["dist/cli.js"];

  for (const candidate of candidates) {
    const path = join(root, candidate);
    if (existsSync(path)) return { runtime, entry: realpathSync(path) };
  }
  return null;
}

/** The command `agentlog init` registers for Claude Code. */
export function claudeHookCommand(options: ClaudeHookCommandOptions = {}): string {
  const resolved = resolveHookEntry(options);
  if (!resolved) return BARE_CLAUDE_HOOK_COMMAND;
  return `${shellQuote(resolved.runtime)} ${shellQuote(resolved.entry)} hook`;
}

const WORD = String.raw`(?:'[^']*'|"[^"]*"|[^\s'"]+)`;
const ENTRY_SUFFIX = String.raw`agentlog/(?:src/cli\.ts|dist/cli\.js)`;
const ENTRY = String.raw`(?:'[^']*${ENTRY_SUFFIX}'|"[^"]*${ENTRY_SUFFIX}"|[^\s'"]*${ENTRY_SUFFIX})`;
const BIN = String.raw`(?:'[^']*/agentlog'|"[^"]*/agentlog"|[^\s'"]*/agentlog)`;

/** `<runtime> <.../agentlog/src/cli.ts|dist/cli.js> hook` */
const PINNED_RE = new RegExp(String.raw`^${WORD}\s+${ENTRY}\s+hook$`);
/** `/abs/path/to/agentlog hook` */
const ABSOLUTE_BIN_RE = new RegExp(String.raw`^${BIN}\s+hook$`);

/** True for any form of the Claude hook command AgentLog has registered. */
export function isAgentlogClaudeHookCommand(command: string): boolean {
  const trimmed = command.trim();
  return trimmed === BARE_CLAUDE_HOOK_COMMAND || ABSOLUTE_BIN_RE.test(trimmed) || PINNED_RE.test(trimmed);
}

/** True when the registered command still needs PATH to find `agentlog` or `bun`. */
export function isPathDependentClaudeHookCommand(command: string): boolean {
  return isAgentlogClaudeHookCommand(command) && !PINNED_RE.test(command.trim());
}
