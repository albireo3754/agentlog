import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  hasAgentlogCodexNotify,
  inspectCodexNotifyState,
  uninstallCodexNotify,
} from "../codex-settings.js";

const LEGACY_NOTIFY = 'notify = ["agentlog", "codex-notify"]';

function fixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", name), "utf-8");
}

describe("legacy codex notify cleanup", () => {
  it("detects an AgentLog notify left by an older install", () => {
    expect(hasAgentlogCodexNotify(LEGACY_NOTIFY + "\n")).toBe(true);
    expect(hasAgentlogCodexNotify(fixture("codex-config-existing-notify.toml"))).toBe(false);
  });

  it("reports multi-line notify arrays as unsupported", () => {
    expect(inspectCodexNotifyState(fixture("codex-config-unsupported-notify.toml")).kind).toBe("unsupported");
  });

  it("restores the previous notify command", () => {
    const restored = uninstallCodexNotify(LEGACY_NOTIFY + "\n", ["node", "/tmp/existing-notify.js"]);

    expect(restored.changed).toBe(true);
    expect(restored.toml).toContain('notify = ["node", "/tmp/existing-notify.js"]');
    expect(hasAgentlogCodexNotify(restored.toml)).toBe(false);
  });

  it("removes the AgentLog notify line when no previous notify existed", () => {
    const original = fixture("codex-config-no-notify.toml");
    const restored = uninstallCodexNotify(LEGACY_NOTIFY + "\n" + original, null);

    expect(restored.changed).toBe(true);
    expect(restored.toml).not.toContain(LEGACY_NOTIFY);
    expect(restored.toml.trim()).toBe(original.trim());
  });

  it("leaves another tool's notify and table-scoped notify alone", () => {
    for (const name of ["codex-config-existing-notify.toml", "codex-config-profile-notify.toml"]) {
      const original = fixture(name);
      const result = uninstallCodexNotify(original, null);
      expect(result.changed).toBe(false);
      expect(result.toml).toBe(original);
    }
  });
});
