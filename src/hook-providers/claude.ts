import { CLAUDE_SETTINGS_PATH, inspectClaudeHookState, registerHook, unregisterHook } from "../claude-settings.js";
import { claudeHookCommand } from "../hook-command.js";
import type { AgentLogConfig } from "../types.js";
import type { HookProvider } from "./types.js";

export const claudeProvider: HookProvider = {
  id: "claude",
  label: "Claude Code",
  configFlag: "claudeHookInstalled",
  get command() {
    return claudeHookCommand();
  },

  install() {
    const command = claudeHookCommand();
    registerHook(command);
    return {
      changed: true,
      messages: [`Hook registered: ${CLAUDE_SETTINGS_PATH}`, `  command: ${command}`],
      configPatch: { claudeHookInstalled: true },
    };
  },

  uninstall() {
    const changed = unregisterHook();
    return {
      changed,
      messages: [
        changed
          ? `Hook removed: ${CLAUDE_SETTINGS_PATH}`
          : "Hook not found (already removed or never registered)",
      ],
      configPatch: { claudeHookInstalled: undefined },
    };
  },

  inspect() {
    const state = inspectClaudeHookState();
    if (state.kind === "registered") return { kind: "registered", detail: CLAUDE_SETTINGS_PATH };
    if (state.kind === "path_dependent") {
      return {
        kind: "needs_migration",
        detail: `${CLAUDE_SETTINGS_PATH} — \`${state.command}\` depends on PATH (fails as "command not found" when ~/.bun/bin is missing)`,
        repairHint: "run: agentlog init to register the hook with absolute runtime paths",
      };
    }
    if (state.kind === "unsupported") {
      return {
        kind: "unsupported",
        detail: `${CLAUDE_SETTINGS_PATH} — ${state.reason}`,
        repairHint: "run: agentlog init to migrate AgentLog hook, or fix Claude settings",
      };
    }
    return {
      kind: "missing",
      detail: "not registered",
      repairHint: "run: agentlog init to re-register",
    };
  },

  isRelevant(config: AgentLogConfig | null) {
    return config?.claudeHookInstalled === true;
  },
};
