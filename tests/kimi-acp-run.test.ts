import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KimiAdapter } from "../src/adapters/kimi.js";
import { applyKimiPrintDefaults, KIMI_ACP_NO_TOOLS_ENTRY, kimiAcpTurnFailure, kimiPrintPolicy } from "../src/kimi-acp-home.js";
import { KIMI_ACP_EXIT_GRACE_MS, KimiAcpRun } from "../src/kimi-acp-run.js";
import { KIMI_ACP_CANCELED, kimiAcpCarries, kimiAcpPromptBlocks, kimiAcpSlashCommand } from "../src/kimi-acp-protocol.js";
import { KIMI_WEB_TOOLS } from "../src/kimi-run-policy.js";
import { MAX_ARGV_PROMPT_BYTES } from "../src/process-runner.js";
import type { RunRequest } from "../src/types.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";

// Regression for the run.prompt-stdin cell on kimi: print mode takes the
// prompt only in argv, so a prompt past the argv bound was refused. It now
// rides `kimi acp` (JSON-RPC on stdin) in every run mode, experiment runs
// included (tests/experiment-kimi-acp.test.ts), and never appears in argv.
const SERVER = join(import.meta.dir, "fixtures", "kimi-acp-server.mjs");
// Multi-byte text and a newline, so byte counts and JSON escaping both matter.
const BIG = "Summarize: é\n".repeat(4000);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function fixture() {
  const scratch = join(import.meta.dir, "../scratch");
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "kimi-acp-"));
  const brand = join(home, ".kimi-code");
  mkdirSync(brand);
  // The operator's own settings: every non-hermetic policy home must keep them.
  writeFileSync(join(brand, "config.toml"), 'default_model = "chosen"\n[tools]\ndisabled = ["Bash"]\n');
  const cwd = join(home, "work");
  // A Git root, so a hermetic run's project scan ends at this directory.
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const promptFile = join(home, "prompt.md");
  writeFileSync(promptFile, BIG);
  const log = join(cwd, "fake-log.json");
  const fake = createFakeBinaryEnv({ kimi: `if [ "$1" = "--version" ]; then echo 2.9.1; exit 0; fi\nexec bun '${SERVER}' "$@"` });
  const run = (extra: string[], mode = "ok", file = promptFile) => {
    writeFileSync(join(cwd, "fake-mode"), mode);
    return runCli(["run", "-a", "kimi", "--no-sandbox", "--auto", "high", "--cwd", cwd, "-f", file, ...extra],
      { ...fake.env, HOME: home, CODEMUX_CALL_LOG: join(home, "calls.jsonl") });
  };
  const readLog = () => JSON.parse(readFileSync(log, "utf8")) as Record<string, any>;
  return { home, brand, cwd, log, run, readLog, cleanup: () => { fake.cleanup(); rmSync(home, { recursive: true, force: true }); } };
}

describe("kimi ACP prompt carrier, end to end against a fake `kimi acp`", () => {
  test("an oversized prompt is delivered whole over stdin and the reply and usage come back", async () => {
    expect(Buffer.byteLength(BIG)).toBeGreaterThan(MAX_ARGV_PROMPT_BYTES);
    const f = fixture();
    try {
      const result = await f.run(["-m", "test-model"]);
      expect(result.stderr).not.toContain("passes prompts in argv");
      expect(result.exitCode).toBe(0);
      // The thought chunk is not answer text; the tool call splits two messages.
      expect(result.stdout).toBe("Working\n\nA\nB\n");
      const log = f.readLog();
      // The model rides session/set_model: `kimi acp` documents no --model option.
      expect(log.argv).toEqual(["acp"]);
      expect(JSON.stringify(log.argv)).not.toContain("Summarize");
      expect(log.methods).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
      expect(log.capabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
      expect(log.cwd).toBe(f.cwd);
      expect(log.mcpServers).toEqual([]);
      expect(log.modeId).toBe("auto");
      expect(log.modelId).toBe("test-model");
      expect(log.promptBlocks).toBe(1);
      expect(log.promptType).toBe("text");
      expect(log.promptBytes).toBe(Buffer.byteLength(BIG));
      expect(log.promptSha256).toBe(sha256(BIG));
      expect(log.permission).toEqual({ outcome: { outcome: "selected", optionId: "approve_once" } });
      expect(log.stdinClosed).toBe(true);
      // A plain run keeps the operator's HOME and settings; only KIMI_CODE_HOME
      // moves, to a private copy that carries print mode's four defaults.
      expect(log.home).toBe(f.home);
      expect(log.kimiHomeEnv.startsWith(join(f.brand, ".codemux-hermetic") + "/")).toBe(true);
      const config = Bun.TOML.parse(log.config) as Record<string, any>;
      expect(config.default_model).toBe("chosen");
      expect(config.tools).toEqual({ disabled: ["Bash"] });
      expect(config.task).toEqual({ bash_task_timeout_s: 0 });
      expect(config.loop_control).toEqual({ max_steps_per_turn: 0 });
      expect(config.subagent).toEqual({ timeout_ms: 0 });
      expect(config.swarm).toEqual({ timeout_ms: 0 });
      expect(readFileSync(join(f.brand, "config.toml"), "utf8")).toBe('default_model = "chosen"\n[tools]\ndisabled = ["Bash"]\n');
      const calls = readFileSync(join(f.home, "calls.jsonl"), "utf8").trim().split("\n");
      expect((JSON.parse(calls.at(-1)!) as { usage: { total_tokens: number } }).usage.total_tokens).toBe(36);
    } finally { f.cleanup(); }
  });

  test("--result-json carries the reply, the ACP session id and the wire-log usage", async () => {
    const f = fixture();
    try {
      const result = await f.run(["--result-json"]);
      expect(result.exitCode).toBe(0);
      const envelope = JSON.parse(result.stdout) as { session_id: string; codemux: { agent: string; usage: Record<string, unknown> } };
      expect(JSON.stringify(envelope)).toContain("Working\\n\\nA\\nB");
      expect(envelope.session_id).toBe(KIMI_STREAM_SESSION);
      expect(envelope.codemux.agent).toBe("kimi");
      expect(envelope.codemux.usage).toMatchObject({ input_tokens: 10, cached_input_tokens: 22, output_tokens: 4, total_tokens: 36 });
      // No model was requested: the server keeps its default and no set_model is sent.
      expect(f.readLog().methods).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
      expect(f.readLog().argv).toEqual(["acp"]);
    } finally { f.cleanup(); }
  });

  test("--hermetic runs the ACP server in the private home, with no flag print mode would add", async () => {
    const f = fixture();
    try {
      const result = await f.run(["--hermetic", "--result-json"]);
      expect(result.stderr).not.toContain("passes prompts in argv");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).codemux.usage.total_tokens).toBe(36);
      const log = f.readLog();
      expect(log.argv).toEqual(["acp"]);
      expect(log.promptSha256).toBe(sha256(BIG));
      // HOME and KIMI_CODE_HOME name one run-owned home under the operator's, removed afterward.
      expect(log.home.startsWith(join(f.brand, ".codemux-hermetic") + "/")).toBe(true);
      expect(log.kimiHomeEnv).toBe(join(log.home, ".kimi-code"));
      expect(log.noAutoUpdate).toBe("1");
      expect(existsSync(log.home)).toBe(false);
      // The filtered config: the operator's tool settings are not copied, and no allowlist is added.
      const config = Bun.TOML.parse(log.config) as Record<string, unknown>;
      expect(config.default_model).toBe("chosen");
      expect(config.tools).toBeUndefined();
    } finally { f.cleanup(); }
  });

  test.each([[["--tools", "none"]], [["--hermetic", "--tools", "none"]]])("--tools none rides the private home's tool allowlist: %p", async (extra) => {
    const f = fixture();
    try {
      const result = await f.run(extra);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Working\n\nA\nB\n");
      const log = f.readLog();
      expect(log.argv).toEqual(["acp"]);
      expect(log.kimiHomeEnv).not.toBeNull();
      expect(log.kimiHomeEnv.startsWith(join(f.brand, ".codemux-hermetic") + "/")).toBe(true);
      const tools = (Bun.TOML.parse(log.config) as { tools: { enabled: string[]; disabled?: string[] } }).tools;
      expect(tools.enabled).toEqual([KIMI_ACP_NO_TOOLS_ENTRY]);
      // A non-hermetic run keeps the operator's own restrictions beside the allowlist.
      if (!extra.includes("--hermetic")) expect(tools.disabled).toEqual(["Bash"]);
      // The operator's config is untouched and nothing is left in the real home.
      expect(readFileSync(join(f.brand, "config.toml"), "utf8")).toBe('default_model = "chosen"\n[tools]\ndisabled = ["Bash"]\n');
      expect(existsSync(join(f.brand, ".codemux"))).toBe(false);
      expect(readdirSync(join(f.brand, ".codemux-hermetic"))).toEqual([]);
    } finally { f.cleanup(); }
  });

  test("the run waits for a background task and prints the turn its completion steers", async () => {
    const f = fixture();
    try {
      const result = await f.run([], "background");
      expect(result.exitCode).toBe(0);
      // The server sent no update for the steered turn: its text comes from the wire log.
      expect(result.stdout).toBe("Working\n\nA\nB\n\nsteered reply\n");
      // stdin stayed open until the steered turn had ended.
      expect(f.readLog().closedAfterSteer).toBe(true);
    } finally { f.cleanup(); }
  });

  // Regression for the live run of 2026-12-11 (Kimi 2.7.2): both turns
  // completed and stdin was closed, the server stayed alive, and the run
  // ended at its 400 s timeout with exit 124 and the whole reply in hand.
  test("a server that outlives its closed stdin is stopped and the completed run keeps its result", async () => {
    const f = fixture();
    try {
      const started = Date.now();
      const result = await f.run(["--timeout", "60"], "linger");
      expect(result.stderr).not.toContain("timed out");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Working\n\nA\nB\n");
      expect(f.readLog().stdinClosed).toBe(true);
      expect(Date.now() - started).toBeLessThan(KIMI_ACP_EXIT_GRACE_MS + 8000);
    } finally { f.cleanup(); }
  }, 30_000);

  test("a steered turn that fails fails the run, as print mode does", async () => {
    const f = fixture();
    try {
      const result = await f.run([], "steer-failed");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("kimi acp steered turn ended as");
    } finally { f.cleanup(); }
  });

  // Review 12, correctness 1: a failed run only closed stdin, so a server
  // that stayed alive held the run until its timeout, and the timeout
  // replaced the recorded failure.
  test("a server that outlives its closed stdin after a failed run is stopped and the failure is kept", async () => {
    const f = fixture();
    try {
      const started = Date.now();
      const result = await f.run(["--timeout", "60"], "linger-failed");
      expect(result.stderr).not.toContain("timed out");
      expect(result.exitCode).not.toBe(0);
      expect(result.exitCode).not.toBe(124);
      expect(result.stderr).toContain("kimi acp steered turn ended as");
      expect(Date.now() - started).toBeLessThan(KIMI_ACP_EXIT_GRACE_MS + 10_000);
    } finally { f.cleanup(); }
  }, 40_000);

  test("print_background_mode = exit ends the run with the first turn", async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.brand, "config.toml"), '[task]\nprint_background_mode = "exit"\nbash_task_timeout_s = 9\n[loop_control]\nmax_steps_per_turn = 7\n');
      const result = await f.run([], "background");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Working\n\nA\nB\n");
      const log = f.readLog();
      expect(log.closedAfterSteer).toBe(false);
      // Values the operator set are kept; only unset keys take print mode's default.
      const config = Bun.TOML.parse(log.config) as Record<string, any>;
      expect(config.task).toEqual({ print_background_mode: "exit", bash_task_timeout_s: 9 });
      expect(config.loop_control).toEqual({ max_steps_per_turn: 7 });
      expect(config.swarm).toEqual({ timeout_ms: 0 });
    } finally { f.cleanup(); }
  });

  test("--no-web rides the private home's disabled tools", async () => {
    const f = fixture();
    try {
      const result = await f.run(["--no-web"]);
      expect(result.exitCode).toBe(0);
      const log = f.readLog();
      expect(log.argv).toEqual(["acp"]);
      const tools = (Bun.TOML.parse(log.config) as { tools: { enabled?: string[]; disabled: string[] } }).tools;
      expect(tools.disabled).toEqual(["Bash", ...KIMI_WEB_TOOLS]);
      expect(tools.enabled).toBeUndefined();
    } finally { f.cleanup(); }
  });

  test("a prompt the server would read as a slash command is split after its slash and still delivered whole", async () => {
    const f = fixture();
    try {
      const prompt = `/compact ${BIG}`;
      const file = join(f.home, "slash.md");
      writeFileSync(file, prompt);
      const result = await f.run([], "ok", file);
      expect(result.exitCode).toBe(0);
      const log = f.readLog();
      expect(log.promptBlocks).toBe(2);
      expect(log.firstBlock).toBe("/");
      expect(log.promptBytes).toBe(Buffer.byteLength(prompt));
      expect(log.promptSha256).toBe(sha256(prompt));
    } finally { f.cleanup(); }
  });

  test.each([
    ["auth", "kimi acp requires a login"],
    ["refusal", "kimi acp turn ended with stop reason"],
    ["die", "kimi acp ended during session/prompt before the turn completed"],
    // The server answers end_turn for a failed turn; the wire log's turn.ended record tells.
    ["failed", 'kimi acp turn ended as "failed" (provider.rate_limited: synthetic provider failure)'],
  ])("a failed ACP run fails the codemux run: %s", async (mode, text) => {
    const f = fixture();
    try {
      const result = await f.run([], mode);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(text);
    } finally { f.cleanup(); }
  });

  test("a small prompt from a file rides the carrier too: its text is in no argument", async () => {
    const f = fixture();
    try {
      const small = join(f.home, "small.md");
      writeFileSync(small, "hello");
      const result = await f.run([], "ok", small);
      expect(result.exitCode).toBe(0);
      expect(f.readLog().argv).toEqual(["acp"]);
    } finally { f.cleanup(); }
  });
});

describe("kimi ACP prompt carrier rules", () => {
  const home = () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "kimi-acp-unit-"));
    mkdirSync(join(dir, ".kimi-code"));
    mkdirSync(join(dir, "work", ".git"), { recursive: true });
    return dir;
  };
  const request = (prompt: string, extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "kimi", prompt, ...extra });
  const big = "a".repeat(MAX_ARGV_PROMPT_BYTES + 1);

  test("a prompt from a file or stdin rides the carrier at any size; a command-line prompt keeps print mode", () => {
    const dir = home();
    try {
      const adapter = new KimiAdapter({ HOME: dir }, dir);
      const small = request("say OK", { promptOffArgv: true });
      expect(kimiAcpCarries(small)).toBe(true);
      expect(adapter.promptInArgv(small)).toBe(false);
      const carried = adapter.prepareRun(small);
      try {
        const command = adapter.buildRunCommand(small, carried);
        expect(command).toEqual(["env", `KIMI_CODE_HOME=${carried.kimiHermeticHome!.kimiHome}`, "kimi", "acp"]);
        // No argument carries the prompt text.
        expect(command.some((argument) => argument.includes("say OK"))).toBe(false);
        expect(carried.stdoutSink).toBeInstanceOf(KimiAcpRun);
      } finally { adapter.cleanupRunSync(carried); }
      expect(kimiAcpCarries(request("say OK"))).toBe(false);
      expect(kimiAcpCarries(request("say OK", { promptOffArgv: false }))).toBe(false);
      // A NUL byte is refused before any carrier is asked; it selects none.
      expect(kimiAcpCarries(request("a\0b", { promptOffArgv: true }))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a command-line prompt rides the carrier only past the argv bound, and a NUL byte stays refused", () => {
    const dir = home();
    try {
      const adapter = new KimiAdapter({ HOME: dir }, dir);
      const edge = "a".repeat(MAX_ARGV_PROMPT_BYTES);
      expect(kimiAcpCarries(request(edge))).toBe(false);
      expect(adapter.promptInArgv(request(edge))).toBe(true);
      expect(adapter.buildRunCommand(request(edge)).slice(-2)).toEqual(["--prompt", edge]);
      expect(kimiAcpCarries(request(big))).toBe(true);
      expect(adapter.promptInArgv(request(big))).toBe(false);
      expect(adapter.buildRunCommand(request(big, { model: "m" }))).toEqual(["kimi", "acp"]);
      const carried = adapter.prepareRun(request(big));
      expect(adapter.buildRunCommand(request(big), carried)).toEqual(["env", `KIMI_CODE_HOME=${carried.kimiHermeticHome!.kimiHome}`, "kimi", "acp"]);
      adapter.cleanupRunSync(carried);
      expect(adapter.getStdinInput(request(big))).toBeNull();
      adapter.validateRunRequest(request(big, { cwd: dir }));
      // The universal rule, for every harness: no carrier is asked.
      expect(() => adapter.validateRunRequest(request(edge + "\0", { cwd: dir }))).toThrow("prompt must not contain a NUL byte");
      expect(carried.stdoutSink).toBeInstanceOf(KimiAcpRun);
      expect(adapter.prepareRun(request(edge)).stdoutSink).not.toBeInstanceOf(KimiAcpRun);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an experiment run is carried too; only the control probe keeps print mode", () => {
    const dir = home();
    try {
      const adapter = new KimiAdapter({ HOME: dir }, dir);
      const spec = join(dir, "work", "spec.json");
      writeFileSync(spec, JSON.stringify({ name: "experiment", command: process.execPath, args: [], env: [], accept_harness_prefix: ["kimi-wall-time"] }));
      for (const extra of [{ experimentMcp: spec }, { experimentProjectSettings: true }] as Partial<RunRequest>[]) {
        const experiment = request(big, { cwd: join(dir, "work"), hermetic: true, tools: "none", autonomy: "read-only", sandboxed: true, ...extra });
        expect(kimiAcpCarries(experiment)).toBe(true);
        expect(adapter.promptInArgv(experiment)).toBe(false);
      }
      // The control probe of `check --experiment-mcp` is not hermetic and carries codemux's own prompt.
      const control = request(big, { cwd: join(dir, "work"), tools: "none", autonomy: "read-only", sandboxed: true, experimentMcp: spec });
      expect(kimiAcpCarries(control)).toBe(false);
      expect(adapter.promptInArgv(control)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("every policy mode builds an ACP command line with only the home redirect", () => {
    const dir = home();
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "playwright-mcp"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(join(bin, "playwright-mcp"), 0o700);
      const adapter = new KimiAdapter({ HOME: dir, PATH: bin }, dir);
      const build = (extra: Partial<RunRequest>) => {
        const full = request(big, { cwd: join(dir, "work"), autonomy: "high", model: "m", ...extra });
        adapter.validateRunRequest(full);
        const context = adapter.prepareRun(full);
        try {
          const argv = adapter.buildRunCommand(full, context);
          const kimiHome = context.kimiHermeticHome?.kimiHome;
          return { argv, kimiHome, mcp: kimiHome && existsSync(join(kimiHome, "mcp.json")) ? readFileSync(join(kimiHome, "mcp.json"), "utf8") : null };
        } finally { adapter.cleanupRunSync(context); }
      };
      for (const extra of [{}, { web: false }, { tools: "none" }, { sandboxed: true, enablePlaywrightMcp: true }] as Partial<RunRequest>[]) {
        const built = build(extra);
        expect(built.argv).toEqual(["env", `KIMI_CODE_HOME=${built.kimiHome}`, "kimi", "acp"]);
      }
      // Playwright rides the private mcp.json, which the ACP server loads from KIMI_CODE_HOME.
      expect(Object.keys(JSON.parse(build({ sandboxed: true, enablePlaywrightMcp: true }).mcp!).mcpServers)).toEqual(["playwright"]);
      const hermetic = build({ hermetic: true, tools: "none" }).argv;
      expect(hermetic.slice(-2)).toEqual(["kimi", "acp"]);
      expect(hermetic[0]).toBe("env");
      expect(hermetic.some((part) => part.startsWith("HOME="))).toBe(true);
      for (const flag of ["--agent-file", "--skills-dir", "--model", "--prompt"]) expect(hermetic).not.toContain(flag);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("slash detection follows the server's parser, and the split loses no byte", () => {
    expect(kimiAcpSlashCommand("/help")).toBe(true);
    expect(kimiAcpSlashCommand("/ ")).toBe(false);
    expect(kimiAcpSlashCommand(" /help")).toBe(false);
    expect(kimiAcpSlashCommand("/srv/notes.md read this")).toBe(false);
    expect(kimiAcpPromptBlocks("/help me")).toEqual([{ type: "text", text: "/" }, { type: "text", text: "help me" }]);
    expect(kimiAcpPromptBlocks("/srv/notes.md read this")).toEqual([{ type: "text", text: "/srv/notes.md read this" }]);
    // The first block alone is no command for the server's parser.
    expect(kimiAcpSlashCommand(kimiAcpPromptBlocks("/help me")[0]!.text)).toBe(false);
  });

  test("print mode's background rule is read from the private config and Kimi's environment bindings", () => {
    const dir = home();
    try {
      const brand = join(dir, ".kimi-code");
      expect(kimiPrintPolicy(brand, {})).toEqual({ mode: "steer", ceilingMs: 2 ** 31 - 1, maxTurns: 100_000, cronNoJitter: false });
      writeFileSync(join(brand, "config.toml"), '[background]\nkeep_alive_on_exit = true\nprint_max_turns = 3\n[task]\nprint_wait_ceiling_s = 60\n');
      expect(kimiPrintPolicy(brand, {})).toEqual({ mode: "drain", ceilingMs: 60_000, maxTurns: 3, cronNoJitter: false });
      expect(kimiPrintPolicy(brand, { KIMI_CODE_BACKGROUND_PRINT_BACKGROUND_MODE: "exit", KIMI_CODE_BACKGROUND_PRINT_MAX_TURNS: "5", KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: "false" }))
        .toEqual({ mode: "exit", ceilingMs: 60_000, maxTurns: 5, cronNoJitter: false });
      // The legacy table's shell timeout counts as set, as print mode reads it.
      writeFileSync(join(brand, "config.toml"), '[background]\nbash_task_timeout_s = 30\n');
      applyKimiPrintDefaults(brand);
      const config = Bun.TOML.parse(readFileSync(join(brand, "config.toml"), "utf8")) as Record<string, any>;
      expect(config.task).toBeUndefined();
      expect(config.background).toEqual({ bash_task_timeout_s: 30 });
      expect(config.loop_control).toEqual({ max_steps_per_turn: 0 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the wire log's last main-agent turn.ended record decides a failed turn", () => {
    const dir = home();
    try {
      const path = join(dir, "wire.jsonl");
      const write = (records: unknown[]) => writeFileSync(path, records.map((record) => JSON.stringify(record) + "\n").join(""));
      write([{ type: "usage.record" }]);
      expect(kimiAcpTurnFailure(path)).toBeNull();
      write([{ type: "turn.ended", agentId: "main", reason: "completed" }, { type: "turn.ended", agentId: "sub-1", reason: "failed" }]);
      expect(kimiAcpTurnFailure(path)).toBeNull();
      write([{ type: "turn.ended", agentId: "main", reason: "completed" }, { type: "turn.ended", agentId: "main", reason: "blocked" }]);
      expect(kimiAcpTurnFailure(path)).toBe('kimi acp turn ended as "blocked"');
      // Message text that only mentions the record type is not the record.
      write([{ type: "context.append_message", content: 'a "turn.ended" mention with reason failed' }]);
      expect(kimiAcpTurnFailure(path)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a permission request without the canonical approve option is denied, and other reverse requests are refused", () => {
    const written: Record<string, unknown>[] = [];
    let ended = 0;
    const sink = new KimiAcpRun("p");
    sink.start((line) => { written.push(JSON.parse(line) as Record<string, unknown>); }, () => { ended++; }, () => {}, "/work");
    const reply = (id: number, result: unknown) => sink.push(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    reply(1, {}); reply(2, { sessionId: KIMI_STREAM_SESSION }); reply(3, {});
    expect(written.map((message) => message.method)).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
    sink.push(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission",
      params: { options: [{ optionId: "plan_approve", kind: "allow_once" }, { optionId: "plan_revise", kind: "reject_once" }] } }) + "\n");
    expect(written.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "plan_revise" } } });
    sink.push(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { options: [{ optionId: "other" }] } }) + "\n");
    expect(written.at(-1)).toEqual({ jsonrpc: "2.0", id: 9, result: { outcome: { outcome: KIMI_ACP_CANCELED } } });
    sink.push(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "fs/read_text_file", params: { path: "/etc/hosts" } }) + "\n");
    expect(written.at(-1)).toMatchObject({ id: 8, error: { code: -32601 } });
    sink.push(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } }) + "\n");
    // A stale id is not the prompt's response.
    reply(2, { stopReason: "end_turn" });
    expect(ended).toBe(0);
    reply(4, { stopReason: "end_turn" });
    expect(ended).toBe(1);
    const lines = sink.finish().trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([{ role: "assistant", content: "done" }, { role: "meta", type: "session.resume_hint",
      session_id: KIMI_STREAM_SESSION, command: `kimi -r ${KIMI_STREAM_SESSION}`, content: `To resume this session: kimi -r ${KIMI_STREAM_SESSION}` }]);
  });

  test("a process that never answers the handshake is failed and its stdin closed", async () => {
    let ended = 0;
    const sink = new KimiAcpRun("p", undefined, 20);
    sink.start(() => {}, () => { ended++; }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(ended).toBe(1);
    expect(JSON.parse(sink.finish())).toEqual({ type: "error", message: "kimi acp did not finish initialize within 20 ms" });
    // The failed sink asks for its child to be stopped, and a later timeout keeps the cause.
    expect(sink.failedAfterEndMs).toBe(KIMI_ACP_EXIT_GRACE_MS);
    expect(sink.completeAfterEndMs).toBeUndefined();
    expect(JSON.parse(sink.finish({ timedOut: true }))).toEqual({ type: "error", message: "kimi acp did not finish initialize within 20 ms" });
  });

  test("a failure mid-turn cancels the session, closes stdin and prints the wire's error line", () => {
    const written: Record<string, unknown>[] = [];
    let ended = 0;
    const sink = new KimiAcpRun("p");
    sink.start((line) => { written.push(JSON.parse(line) as Record<string, unknown>); }, () => { ended++; }, () => {});
    for (const [id, result] of [[1, {}], [2, { sessionId: KIMI_STREAM_SESSION }], [3, {}]] as const) {
      sink.push(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    }
    sink.push("not json\n");
    expect(written.at(-1)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: KIMI_STREAM_SESSION } });
    expect(ended).toBe(1);
    expect(JSON.parse(sink.finish())).toEqual({ type: "error", message: "kimi acp printed a line that is not a JSON-RPC message" });
  });
});
