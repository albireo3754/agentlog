import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  BARE_CLAUDE_HOOK_COMMAND,
  claudeHookCommand,
  isAgentlogClaudeHookCommand,
  isPathDependentClaudeHookCommand,
} from "../hook-command.js";

function makePackageRoot(parentPrefix = "agentlog-pkg-"): string {
  const root = join(tmpdir(), `${parentPrefix}${Date.now()}-${Math.random().toString(36).slice(2)}`, "agentlog");
  mkdirSync(root, { recursive: true });
  return root;
}

function touch(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "", "utf-8");
}

describe("claudeHookCommand", () => {
  let root: string;

  beforeEach(() => {
    root = makePackageRoot();
  });

  afterEach(() => {
    rmSync(join(root, ".."), { recursive: true, force: true });
  });

  it("pins the bun runtime and the TypeScript entry so the hook does not depend on PATH", () => {
    touch(join(root, "src", "cli.ts"));

    const command = claudeHookCommand({ execPath: "/home/u/.bun/bin/bun", packageRoot: root });

    expect(command).toBe(`/home/u/.bun/bin/bun ${realpathSync(join(root, "src", "cli.ts"))} hook`);
    expect(isAgentlogClaudeHookCommand(command)).toBe(true);
    expect(isPathDependentClaudeHookCommand(command)).toBe(false);
  });

  it("uses the built JavaScript entry when running under node", () => {
    touch(join(root, "src", "cli.ts"));
    touch(join(root, "dist", "cli.js"));

    const command = claudeHookCommand({ execPath: "/usr/local/bin/node", packageRoot: root });

    expect(command).toBe(`/usr/local/bin/node ${realpathSync(join(root, "dist", "cli.js"))} hook`);
    expect(isAgentlogClaudeHookCommand(command)).toBe(true);
  });

  it("falls back to the bare command when no runnable entry exists", () => {
    touch(join(root, "src", "cli.ts"));

    expect(claudeHookCommand({ execPath: "/usr/local/bin/node", packageRoot: root })).toBe(BARE_CLAUDE_HOOK_COMMAND);
  });

  it("shell-quotes paths with spaces and still recognizes the command", () => {
    const spaced = makePackageRoot("agentlog pkg ");
    try {
      touch(join(spaced, "src", "cli.ts"));
      const command = claudeHookCommand({ execPath: "/Users/a b/.bun/bin/bun", packageRoot: spaced });

      expect(command.startsWith("'/Users/a b/.bun/bin/bun' '")).toBe(true);
      expect(command.endsWith("/src/cli.ts' hook")).toBe(true);
      expect(isAgentlogClaudeHookCommand(command)).toBe(true);
    } finally {
      rmSync(join(spaced, ".."), { recursive: true, force: true });
    }
  });
});

describe("isAgentlogClaudeHookCommand", () => {
  it.each([
    "agentlog hook",
    "  agentlog hook  ",
    "/Users/u/.bun/bin/agentlog hook",
    "/Users/u/.bun/bin/bun /Users/u/.bun/install/global/node_modules/@albireo3754/agentlog/src/cli.ts hook",
    "/usr/bin/node /opt/lib/node_modules/@albireo3754/agentlog/dist/cli.js hook",
    "'/Users/a b/bun' '/Users/a b/agentlog/src/cli.ts' hook",
  ])("recognizes %p", (command) => {
    expect(isAgentlogClaudeHookCommand(command)).toBe(true);
  });

  it.each([
    "echo agentlog hook",
    "agentlog hook --source codex",
    "/Users/u/.bun/bin/bun /Users/u/other-tool/src/cli.ts hook",
    "/Users/u/.bun/bin/bun /Users/u/agentlog/src/cli.ts doctor",
    "/Users/u/bin/not-agentlog hook",
  ])("rejects %p", (command) => {
    expect(isAgentlogClaudeHookCommand(command)).toBe(false);
  });

  it("flags commands that need PATH to find agentlog or bun", () => {
    expect(isPathDependentClaudeHookCommand("agentlog hook")).toBe(true);
    // The bin is a `#!/usr/bin/env bun` script, so an absolute bin path still needs bun on PATH.
    expect(isPathDependentClaudeHookCommand("/Users/u/.bun/bin/agentlog hook")).toBe(true);
    expect(isPathDependentClaudeHookCommand("/Users/u/.bun/bin/bun /x/agentlog/src/cli.ts hook")).toBe(false);
  });
});
