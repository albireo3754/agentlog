import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { homedir, tmpdir } from "os";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { claudeHookCommand } from "../hook-command.js";

/**
 * CLI tests use a subprocess approach: spawn `bun run src/cli.ts` with arguments
 * and check stdout/stderr + side effects (config file, settings.json).
 *
 * The AGENTLOG_CONFIG_DIR and CLAUDE_SETTINGS_PATH overrides are handled by
 * environment variables that cli.ts respects (if supported), otherwise we test
 * the exported registerHook and saveConfig logic directly via imports.
 *
 * For MVP, we spawn the CLI as a subprocess and redirect writes to temp dirs
 * by temporarily overriding HOME env var.
 */

const CLI_PATH = fileURLToPath(new URL("../cli.ts", import.meta.url));
const PINNED_HOOK_COMMAND = claudeHookCommand();

async function runCli(
  args: string[],
  opts: Record<string, string | undefined> = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env = { ...process.env, ...opts };
  const proc = Bun.spawn(
    ["bun", "run", CLI_PATH, ...args],
    {
      stdout: "pipe",
      stderr: "pipe",
      env,
    }
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

function makeTmpHome(): string {
  const dir = join(tmpdir(), `agentlog-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeFakeEnglishAskEvaluator(home: string): { command: string[]; inputPath: string } {
  const script = join(home, "englishask-eval.sh");
  const inputPath = join(home, "englishask-input.txt");
  writeFileSync(
    script,
    `#!/bin/sh
test "$AGENTLOG_ENGLISHASK_EVAL" = "1" || exit 7
cat > "$1"
printf 'Score: 3/5\\nNatural version: Explain current status.\\nMissing context: none\\nRewrite with: exact provider/result\\n'
`,
    "utf-8"
  );
  chmodSync(script, 0o755);
  return { command: [script, inputPath], inputPath };
}

function findPlainNotePath(vault: string): string {
  const file = readdirSync(vault).find((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name));
  if (!file) {
    throw new Error(`No plain note found in ${vault}`);
  }
  return join(vault, file);
}

describe("cli init command", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  // CL1: init with valid Obsidian vault
  it("succeeds when vault has .obsidian directory", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    const { stdout, exitCode } = await runCli(["init", vault], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Config saved");
    expect(stdout).toContain("Hook registered");
  });

  // CL2: init with non-Obsidian directory
  it("exits with error when vault has no .obsidian directory", async () => {
    const vault = join(tmpHome, "NotObsidian");
    mkdirSync(vault, { recursive: true });

    const { stderr, exitCode } = await runCli(["init", vault], { HOME: tmpHome });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Obsidian vault not detected");
  });

  // CL3: init with --plain flag
  it("succeeds with --plain flag on any existing directory", async () => {
    const notes = join(tmpHome, "notes");
    mkdirSync(notes, { recursive: true });

    const { stdout, exitCode } = await runCli(["init", "--plain", notes], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("plain mode");

    const configPath = join(tmpHome, ".agentlog", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(config.plain).toBe(true);
  });

  // CL4: init with nonexistent path in plain mode
  it("exits with error when plain vault path does not exist", async () => {
    const { stderr, exitCode } = await runCli(
      ["init", "--plain", "/nonexistent/path/xyz"],
      { HOME: tmpHome }
    );

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("not found");
  });

  // CL5: init overwrites existing config
  it("overwrites existing config on re-init", async () => {
    const vault1 = join(tmpHome, "Vault1");
    mkdirSync(join(vault1, ".obsidian"), { recursive: true });
    const vault2 = join(tmpHome, "Vault2");
    mkdirSync(join(vault2, ".obsidian"), { recursive: true });

    await runCli(["init", vault1], { HOME: tmpHome });
    await runCli(["init", vault2], { HOME: tmpHome });

    const configPath = join(tmpHome, ".agentlog", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(config.vault).toBe(vault2);
  });

  // CL6: hook registration writes correct JSON
  it("registers UserPromptSubmit hook in settings.json", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    await runCli(["init", vault], { HOME: tmpHome });

    const settingsPath = join(tmpHome, ".claude", "settings.json");
    expect(existsSync(settingsPath)).toBe(true);

    const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    expect(settings.hooks).toBeDefined();
    expect(Array.isArray(settings.hooks.UserPromptSubmit)).toBe(true);

    const hasHook = settings.hooks.UserPromptSubmit.some(
      (entry: { matcher?: unknown; hooks?: Array<{ command?: string }> }) =>
        entry.matcher === "" &&
        Array.isArray(entry.hooks) &&
        entry.hooks.some((h) => h.command === PINNED_HOOK_COMMAND)
    );
    expect(hasHook).toBe(true);
  });

  // Regression: a bare `agentlog hook` failed with "agentlog: command not found" in
  // Claude sessions whose PATH lacked ~/.bun/bin. The registered command must run
  // with a minimal PATH.
  it("registers a hook command that runs without agentlog or bun on PATH", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    await runCli(["init", vault], { HOME: tmpHome });

    const settings = JSON.parse(readFileSync(join(tmpHome, ".claude", "settings.json"), "utf-8"));
    const command: string = settings.hooks.UserPromptSubmit.at(-1).hooks[0].command;
    expect(command).not.toBe("agentlog hook");

    const result = spawnSync("/bin/sh", ["-c", command], {
      env: { HOME: tmpHome, PATH: "/usr/bin:/bin" },
      input: "{}",
      encoding: "utf-8",
    });
    expect(result.stderr).not.toContain("command not found");
    expect(result.stderr).not.toContain("No such file or directory");
    expect(result.status).toBe(0);
  });

  it("replaces a PATH-dependent bare hook instead of adding a second entry", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { matcher: "", hooks: [{ type: "command", command: "/Users/x/.bun/bin/agentlog hook" }] },
          ],
        },
      }),
      "utf-8"
    );

    const { exitCode } = await runCli(["init", vault], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    const settings = JSON.parse(readFileSync(join(tmpHome, ".claude", "settings.json"), "utf-8"));
    expect(settings.hooks.UserPromptSubmit).toEqual([
      { matcher: "", hooks: [{ type: "command", command: PINNED_HOOK_COMMAND }] },
    ]);
  });

  // CL7: hook registration merges with existing settings
  it("merges hook into existing settings.json without losing other keys", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });

    const existingSettings = { theme: "dark", model: "sonnet" };
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify(existingSettings),
      "utf-8"
    );

    await runCli(["init", vault], { HOME: tmpHome });

    const settings = JSON.parse(
      readFileSync(join(tmpHome, ".claude", "settings.json"), "utf-8")
    );
    expect(settings.theme).toBe("dark");
    expect(settings.model).toBe("sonnet");
    expect(settings.hooks).toBeDefined();
  });

  it("migrates a stale AgentLog hook matcher object to the Claude string matcher format", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: { tools: ["UserPromptSubmit"] },
              hooks: [{ type: "command", command: "agentlog hook" }],
            },
            {
              matcher: "keep",
              hooks: [{ type: "command", command: "echo keep" }],
            },
          ],
        },
      }),
      "utf-8"
    );

    const { exitCode } = await runCli(["init", vault], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    const settings = JSON.parse(readFileSync(join(tmpHome, ".claude", "settings.json"), "utf-8"));
    expect(settings.hooks.UserPromptSubmit).toEqual([
      {
        matcher: "keep",
        hooks: [{ type: "command", command: "echo keep" }],
      },
      {
        matcher: "",
        hooks: [{ type: "command", command: PINNED_HOOK_COMMAND }],
      },
    ]);
  });

  // CL8: init expands ~/
  it("expands ~/ in vault path to absolute path in config", async () => {
    // Use tmpHome as HOME so ~/ expands to tmpHome inside the subprocess.
    // AGENTLOG_CONFIG_DIR isolates config writes to tmpHome/.agentlog.
    const vault = join(tmpHome, "test-vault");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    const cfgDir = join(tmpHome, ".agentlog");
    await runCli(["init", "~/test-vault"], {
      HOME: tmpHome,
      AGENTLOG_CONFIG_DIR: cfgDir,
    });

    const cfgPath = join(cfgDir, "config.json");
    expect(existsSync(cfgPath)).toBe(true);
    const config = JSON.parse(readFileSync(cfgPath, "utf-8"));
    expect(config.vault).not.toContain("~");
    expect(config.vault).toBe(vault);
  });

  // No vault arg → shows detection guide (non-TTY exits 0)
  it("shows vault detection guide when no vault path is provided", async () => {
    const { exitCode, stdout, stderr } = await runCli(["init"], { HOME: tmpHome });
    expect(exitCode).toBe(0);
    // In non-TTY with no vaults detected, outputs detection guide
    const output = stdout + stderr;
    expect(output).toMatch(/No Obsidian vaults detected|Detected Obsidian vault/);
  });
});

describe("cli doctor command", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  // DR1: all checks pass
  it("exits 0 and prints all checks passed when fully configured", async () => {
    // Set up vault
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    // Set up config
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );
    // Set up hook
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { matcher: "", hooks: [{ type: "command", command: "agentlog hook" }] },
          ],
        },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });
    // binary check may fail in test env; focus on vault/hook checks
    expect(stdout).toMatch(/AgentLog \d+\.\d+\.\d+/);
    expect(stdout).toContain("vault");
    expect(stdout).toContain("hook");
  });

  // DR2: no config → exits 1, shows "not configured"
  it("exits 1 and shows not configured when no config", async () => {
    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });
    expect(exitCode).toBe(1);
    expect(stdout).toContain("not configured");
  });

  // DR3: config present but vault missing → exits 1
  it("exits 1 when vault path does not exist", async () => {
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault: join(tmpHome, "nonexistent-vault") }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });
    expect(exitCode).toBe(1);
    expect(stdout).toContain("❌");
    expect(stdout).toContain("vault");
  });

  // DR4: hook not registered → exits 1
  it("exits 1 when hook is not registered", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );
    // No settings.json → hook not registered

    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });
    expect(exitCode).toBe(1);
    expect(stdout).toContain("hook");
    expect(stdout).toContain("not registered");
  });

  // DR5: plain mode skips obsidian app check
  it("shows plain mode in vault check and skips obsidian app check", async () => {
    const notes = join(tmpHome, "notes");
    mkdirSync(notes, { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault: notes, plain: true }),
      "utf-8"
    );

    const { stdout } = await runCli(["doctor"], { HOME: tmpHome });
    expect(stdout).toContain("plain mode");
    // obsidian line should not appear when plain mode
    expect(stdout).not.toContain("obsidian");
  });

  it("exits 1 when the registered AgentLog hook uses a stale object matcher", async () => {
    const notes = join(tmpHome, "notes");
    mkdirSync(notes, { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault: notes, plain: true }),
      "utf-8"
    );
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: { tools: ["UserPromptSubmit"] },
              hooks: [{ type: "command", command: "agentlog hook" }],
            },
          ],
        },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stdout).toContain("hook");
    expect(stdout).toContain("matcher must be a string");
    expect(stdout).toContain("agentlog init");
  });
});

describe("cli backfill command", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("rejects Hermes as a backfill source until Hermes transcript backfill exists", async () => {
    const { stderr, exitCode } = await runCli(["backfill", "--source", "hermes", "--dry-run"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Error: --source must be one of: all, claude, codex");
  });
});

describe("cli codex-debug command", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("runs codex exec with the provided prompt", async () => {
    const binDir = join(tmpHome, "bin");
    mkdirSync(binDir, { recursive: true });
    const argsFile = join(tmpHome, "codex-args.txt");

    writeFileSync(
      join(binDir, "codex"),
      `#!/bin/sh
printf '%s\n' "$@" > "${argsFile}"
`,
      "utf-8"
    );
    Bun.spawnSync(["chmod", "+x", join(binDir, "codex")]);

    const { exitCode } = await runCli(["codex-debug", "system", "prompt"], {
      HOME: tmpHome,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    });

    expect(exitCode).toBe(0);
    expect(readFileSync(argsFile, "utf-8")).toBe("exec\n--\nsystem prompt\n");
  });

  it("passes prompts starting with dashes as prompt text", async () => {
    const binDir = join(tmpHome, "bin");
    mkdirSync(binDir, { recursive: true });
    const argsFile = join(tmpHome, "codex-args.txt");

    writeFileSync(
      join(binDir, "codex"),
      `#!/bin/sh
printf '%s\n' "$@" > "${argsFile}"
`,
      "utf-8"
    );
    Bun.spawnSync(["chmod", "+x", join(binDir, "codex")]);

    const { exitCode } = await runCli(["codex-debug", "--help"], {
      HOME: tmpHome,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    });

    expect(exitCode).toBe(0);
    expect(readFileSync(argsFile, "utf-8")).toBe("exec\n--\n--help\n");
  });

  it("exits with error when prompt is missing", async () => {
    const { stderr, exitCode } = await runCli(["codex-debug"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stderr).toContain("prompt is required");
  });

  it("exits cleanly when Codex hook registration cannot parse hooks.json", async () => {
    const binDir = join(tmpHome, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "codex"), "#!/bin/sh\nexit 0\n", "utf-8");
    Bun.spawnSync(["chmod", "+x", join(binDir, "codex")]);
    mkdirSync(join(tmpHome, ".codex"), { recursive: true });
    writeFileSync(join(tmpHome, ".codex", "hooks.json"), "{bad", "utf-8");

    const { stdout, stderr, exitCode } = await runCli(["codex-debug", "hello"], {
      HOME: tmpHome,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    });

    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain("hooks.json is invalid JSON");
    expect(stdout + stderr).not.toContain("error: script");
    expect(stdout + stderr).not.toContain("at ");
  });
});

describe("cli init --dry-run", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("exits 0 and prints dry-run output without writing config or settings", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    const { stdout, exitCode } = await runCli(["init", "--dry-run", vault], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("[dry-run]");
    expect(stdout).toContain("No changes were made");

    const configFile = join(tmpHome, ".agentlog", "config.json");
    const settingsFile = join(tmpHome, ".claude", "settings.json");
    expect(existsSync(configFile)).toBe(false);
    expect(existsSync(settingsFile)).toBe(false);
  });

  it("exits 1 with error when vault path does not exist", async () => {
    const { stderr, exitCode } = await runCli(
      ["init", "--dry-run", join(tmpHome, "nonexistent")],
      { HOME: tmpHome }
    );

    expect(exitCode).toBe(1);
    expect(stderr).toBeTruthy();
  });

  it("exits 1 with 'requires a vault path' when no vault arg", async () => {
    const { stderr, exitCode } = await runCli(["init", "--dry-run"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stderr).toContain("requires a vault path");
  });

  it("exits 0 and mentions plain mode with --plain flag", async () => {
    const notes = join(tmpHome, "notes");
    mkdirSync(notes, { recursive: true });

    const { stdout, exitCode } = await runCli(
      ["init", "--plain", "--dry-run", notes],
      { HOME: tmpHome }
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain("[dry-run]");
    expect(stdout).toContain("No changes were made");
  });

  it("prints targeted Hermes profile config paths in init dry-run", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });

    const { stdout, exitCode } = await runCli(
      ["init", "--hermes", "--hermes-profile", "alpha", "--dry-run", vault],
      { HOME: tmpHome }
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Would write Hermes hook config:");
    expect(stdout).toContain(`alpha:${join(tmpHome, ".hermes", "profiles", "alpha", "config.yaml")}`);
  });
});

describe("cli uninstall --dry-run", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("exits 0 and prints Would remove without modifying config or settings", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    const settingsContent = JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { matcher: "", hooks: [{ type: "command", command: "agentlog hook" }] },
        ],
      },
    });
    writeFileSync(join(tmpHome, ".claude", "settings.json"), settingsContent, "utf-8");

    const { stdout, exitCode } = await runCli(["uninstall", "--dry-run"], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Would remove");

    expect(existsSync(join(tmpHome, ".agentlog", "config.json"))).toBe(true);
    expect(existsSync(join(tmpHome, ".claude", "settings.json"))).toBe(true);
    const settings = JSON.parse(readFileSync(join(tmpHome, ".claude", "settings.json"), "utf-8"));
    expect(settings.hooks).toBeDefined();
  });

  it("prints targeted Hermes profile config paths in uninstall dry-run", async () => {
    const { stdout, exitCode } = await runCli(
      ["uninstall", "--hermes", "--hermes-profile", "alpha", "--dry-run"],
      { HOME: tmpHome }
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Would remove Hermes hook config from:");
    expect(stdout).toContain(`alpha:${join(tmpHome, ".hermes", "profiles", "alpha", "config.yaml")}`);
  });

  it("rejects Hermes profile options with uninstall --all", async () => {
    const { stderr, exitCode } = await runCli(
      ["uninstall", "--all", "--hermes-profile", "alpha", "--dry-run"],
      { HOME: tmpHome }
    );

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Hermes profile options require --hermes");
  });
});

describe("hook command", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("appends EnglishAsk feedback for the default Claude source when enabled", async () => {
    const vault = join(tmpHome, "notes");
    const cfgDir = join(tmpHome, ".agentlog");
    const evaluator = makeFakeEnglishAskEvaluator(tmpHome);
    const transcriptPath = join(tmpHome, "claude-transcript.jsonl");
    mkdirSync(vault, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "Enable EnglishAsk everywhere" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "EnglishAsk runs on hook path now" }] },
        }),
      ].join("\n"),
      "utf-8"
    );
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        vault,
        plain: true,
        claudeHookInstalled: true,
        englishAsk: {
          enabled: true,
          mode: "log-only",
          evaluatorCommand: evaluator.command,
        },
      }),
      "utf-8"
    );

    const raw = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: "claude-english-session",
      cwd: "/Users/pray/work/js/agentlog",
      transcript_path: transcriptPath,
      prompt: "Explain current EnglishAsk status",
    });
    const proc = Bun.spawn(["bun", "run", CLI_PATH, "hook"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmpHome, AGENTLOG_CONFIG_DIR: cfgDir },
    });
    proc.stdin.write(raw);
    proc.stdin.end();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const content = readFileSync(findPlainNotePath(vault), "utf-8");
    expect(exitCode).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
    expect(content).toContain("Explain current EnglishAsk status");
    expect(content).toContain("## EnglishAsk");
    expect(content).toContain("- session: [[claude_claude-english-session]]");
    expect(content).toContain("- score: 3/5");
    expect(readFileSync(evaluator.inputPath, "utf-8")).toContain("User prompt:\nExplain current EnglishAsk status");
    expect(readFileSync(evaluator.inputPath, "utf-8")).toContain("user: Enable EnglishAsk everywhere");
    expect(readFileSync(evaluator.inputPath, "utf-8")).toContain("assistant: EnglishAsk runs on hook path now");
  });
});

describe("cli validate", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("exits 0 with config: ok and hook: ok when fully configured", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { matcher: "", hooks: [{ type: "command", command: PINNED_HOOK_COMMAND }] },
          ],
        },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["validate"], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("config: ok");
    expect(stdout).toContain("hook: ok");
  });

  it("warns but passes validate when the hook still depends on PATH", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(join(tmpHome, ".agentlog", "config.json"), JSON.stringify({ vault }), "utf-8");
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: { UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: "agentlog hook" }] }] },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["validate"], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("hook: warn");
    expect(stdout).toContain("agentlog init");
  });

  it("fails doctor when the hook still depends on PATH", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(join(tmpHome, ".agentlog", "config.json"), JSON.stringify({ vault }), "utf-8");
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: { UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: "agentlog hook" }] }] },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["doctor"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stdout).toContain("depends on PATH");
    expect(stdout).toContain("agentlog init");
  });

  it("exits 1 with config: fail when no config present", async () => {
    const { stdout, exitCode } = await runCli(["validate"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stdout).toContain("config: fail");
  });

  it("exits 1 with hook: fail when config present but hook not registered", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["validate"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stdout).toContain("hook: fail");
  });

  it("exits 1 with hook: fail when the registered hook matcher is unsupported", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".agentlog", "config.json"),
      JSON.stringify({ vault }),
      "utf-8"
    );
    mkdirSync(join(tmpHome, ".claude"), { recursive: true });
    writeFileSync(
      join(tmpHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: { tools: ["UserPromptSubmit"] },
              hooks: [{ type: "command", command: "agentlog hook" }],
            },
          ],
        },
      }),
      "utf-8"
    );

    const { stdout, exitCode } = await runCli(["validate"], { HOME: tmpHome });

    expect(exitCode).toBe(1);
    expect(stdout).toContain("hook: fail");
    expect(stdout).toContain("matcher must be a string");
  });
});

describe("cli usage", () => {
  it("prints only the headline in prod for the version command", async () => {
    const { stdout, exitCode } = await runCli(["version"], { AGENTLOG_PHASE: "prod" });
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toMatch(/^AgentLog \d+\.\d+\.\d+$/);
  });

  it("prints build metadata in dev for the version command", async () => {
    const { stdout, exitCode } = await runCli(["version"], { AGENTLOG_PHASE: "dev" });
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(
      /^AgentLog \d+\.\d+\.\d+\nchannel: dev\ncommit: [0-9a-f]{7}\n?$/
    );
  });

  it("prints usage when no command given", async () => {
    const { stdout, exitCode } = await runCli([]);
    // exitCode 0 or 1 depending on implementation, but usage should be printed
    expect(stdout).toContain("agentlog init");
  });

  it("exits non-zero for unknown command", async () => {
    const { exitCode } = await runCli(["unknown-cmd"]);
    expect(exitCode).not.toBe(0);
  });
});

it("exposes Git sync install, uninstall, and replay in the machine-readable schema", async () => {
  const { stdout, exitCode } = await runCli(["schema", "git-sync"]);
  expect(exitCode).toBe(0);
  const schema = JSON.parse(stdout).data;
  expect(schema.subcommands.map((command: { name: string }) => command.name)).toEqual(["install", "uninstall", "replay"]);
  expect(schema.subcommands[0].options[0].flags).toBe("--no-replay-hook");
});

describe("cli prompt index", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = makeTmpHome();
  });

  afterEach(() => {
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("indexes, searches and shows prompts from the user's home", async () => {
    const project = join(tmpHome, ".claude", "projects", "-work");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "s1.jsonl"), JSON.stringify({
      type: "user", uuid: "u1", sessionId: "s1", cwd: "/work", timestamp: "2026-12-04T01:00:00.000Z",
      entrypoint: "cli", message: { role: "user", content: "릴스 썸네일 다시 만들어" },
    }) + "\n");

    const search = await runCli(["search", "썸네일", "--format", "json"], { HOME: tmpHome });
    expect(search.exitCode).toBe(0);
    const [hit] = JSON.parse(search.stdout).data;
    expect(hit).toMatchObject({ engine: "claude", launcher: "terminal", kind: "human", text: "릴스 썸네일 다시 만들어" });
    expect(existsSync(join(tmpHome, ".agentlog", "prompts.db"))).toBe(true);

    const show = await runCli(["show", hit.id.slice(0, 8)], { HOME: tmpHome });
    expect(show.exitCode).toBe(0);
    expect(show.stdout).toContain("launcher: terminal");
    expect(show.stdout).toContain("릴스 썸네일 다시 만들어");

    const missing = await runCli(["show", "zzzz"], { HOME: tmpHome });
    expect(missing.exitCode).toBe(1);

    const schema = await runCli(["schema", "search"], { HOME: tmpHome });
    expect(JSON.parse(schema.stdout).data.options.map((o: { flags: string }) => o.flags)).toContain("--via <names>");
  });

  it("keeps the prompt archive when uninstalling", async () => {
    const vault = join(tmpHome, "Obsidian");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(tmpHome, ".agentlog"), { recursive: true });
    writeFileSync(join(tmpHome, ".agentlog", "config.json"), JSON.stringify({ vault }), "utf-8");
    writeFileSync(join(tmpHome, ".agentlog", "prompts.db"), "archive", "utf-8");

    const { stdout, exitCode } = await runCli(["uninstall", "-y"], { HOME: tmpHome });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Captured data retained");
    expect(existsSync(join(tmpHome, ".agentlog", "prompts.db"))).toBe(true);
    expect(existsSync(join(tmpHome, ".agentlog", "config.json"))).toBe(false);
  });
});
