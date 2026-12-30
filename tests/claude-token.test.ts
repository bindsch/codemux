/** The Claude token file (src/claude-token.ts): one test for each rule. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ZaiAdapter } from "../src/adapters/zai.js";
import { claudeTokenNotes, claudeTokenPath, readClaudeToken } from "../src/claude-token.js";
import * as fileIo from "../src/file-io.js";
import { plantHarnessHomeCanary, runHarnessHomeSessionCanary } from "../src/hermetic-session-canary-home.js";
import { sessionCanary } from "../src/hermetic-session-canary-driver.js";
import { buildScodeCommand } from "../src/sandbox.js";
import type { AgentId } from "../src/types.js";
import { runCli } from "./helpers/cli.js";
import { TOKEN, tokenFixture } from "./helpers/claude-token.js";
import { driveSession } from "./helpers/session-cli.js";

const open: Array<{ cleanup(): void }> = [];
afterEach(() => { for (const item of open.splice(0)) item.cleanup(); });
const fixture = (options?: Parameters<typeof tokenFixture>[0]) => {
  const made = tokenFixture(options);
  open.push(made);
  return made;
};
const DIRECT = ["--no-sandbox", "--auto", "high"];
const REJECTED = JSON.stringify({ type: "result", subtype: "success", is_error: true,
  result: "Failed to authenticate. API Error: 401 OAuth access token is invalid." });

test.each([
  ["without a sandbox", DIRECT],
  ["in a sandbox", ["--sandbox", "--auto", "high"]],
  ["hermetic, in a sandbox", ["--sandbox", "--hermetic", "--auto", "read-only"]],
  ["hermetic, without a sandbox", ["--hermetic", ...DIRECT]],
])("a run %s gets the token, and nothing else ever holds it", async (_name, args) => {
  const f = fixture();
  const result = await f.run([...args, "--result-json"]);
  expect(result.exitCode).toBe(0);
  expect(f.read("token")).toBe(TOKEN);
  expect(result.stdout + result.stderr + f.read("claude-argv") + f.read("scode-argv")).not.toContain(TOKEN);
  expect(readFileSync(join(f.home, "calls.jsonl"), "utf8")).toContain('"claude"');
  expect(f.leaks()).toEqual([]);
}, 30_000);

test("a check gets the token", async () => {
  const f = fixture();
  await runCli(["check", "-a", "claude", ...DIRECT], f.env);
  expect(f.read("token")).toBe(TOKEN);
}, 30_000);

test("the caller-home arm of check --session hands the token to its scratch operator", async () => {
  const f = fixture();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(f.home, ".config");
  const plant = plantHarnessHomeCanary("claude", undefined, { PATH: process.env.PATH }, f.root);
  const seen = join(f.root, "seen");
  const command = spyOn(sessionCanary, "command").mockReturnValue(["/bin/sh", "-c", `printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" > '${seen}'; printf '%s\\n' "$@" > '${seen}-argv'; exit 1`, "sh"]);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await runHarnessHomeSessionCanary({ agent: "claude", autonomy: "read-only", passthroughEnv: [], timeoutMs: 2_000, killGraceMs: 200 }, plant);
    expect(readFileSync(seen, "utf8")).toBe(TOKEN);
    // Its own configuration directory is another one, so the block is named.
    expect(readFileSync(`${seen}-argv`, "utf8")).toContain(`--sandbox-block\n${f.tokenPath}\n`);
  } finally { process.env.XDG_CONFIG_HOME = saved; log.mockRestore(); command.mockRestore(); plant.cleanup(); }
}, 30_000);

test.each(["run", "session"])("%s --print-sandbox shows the block and the kept name, and never opens the file", async (command) => {
  const f = fixture({ mode: 0o000 }); // opening it would refuse
  const flags = ["--sandbox", "--sandbox-scrub-env", "--auto", "high", "--print-sandbox"];
  const result = command === "run" ? await f.run(flags)
    : await runCli(["session", "-a", "claude", "--cwd", f.work, ...flags], f.env);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(f.tokenPath);
  expect(result.stdout).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(result.stdout + result.stderr).not.toContain(TOKEN);
  expect(f.read("token")).toBeNull();
}, 30_000);

async function oneTurn(f: ReturnType<typeof tokenFixture>, flags: string[]): Promise<number | null> {
  const session = await driveSession(["session", "-a", "claude", ...flags, "--auto", "high", "--cwd", f.work,
    "--shutdown-grace", "2", "--pass-env", "FAKE_STATE_DIR,FAKE_CWD"], { ...f.env, FAKE_STATE_DIR: f.root, FAKE_CWD: f.work });
  try {
    session.send({ type: "user", text: "scenario:basic hello" });
    await session.waitFor("turn_completed", (event) => event.type === "turn_completed");
    session.send({ type: "shutdown" });
    return (await session.exit)[0];
  } finally { session.proc.kill(); }
}

test.each([[["--no-sandbox"]], [["--sandbox"]], [["--sandbox", "--hermetic"]], [["--sandbox", "--sandbox-scrub-env"]], [["--sandbox", "home"]]])(
  "a session gets the token: %p", async (flags) => {
    const f = fixture({ session: true });
    const caller = join(f.root, "caller");
    const args = flags.flatMap((flag) => flag === "home" ? ["--harness-home", caller] : [flag]);
    expect(await oneTurn(f, args)).toBe(0);
    expect(f.read("token")).toBe(TOKEN);
    expect(`${f.read("claude-argv")}${f.read("scode-argv")}`).not.toContain(TOKEN);
    if (flags.includes("--sandbox-scrub-env")) {
      expect(f.lines("scode-argv")[f.lines("scode-argv").indexOf("--keep-env") + 1]).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    }
    expect(f.leaks()).toEqual([]);
  }, 30_000);

test("a private session holds no copy of the stored login beside the token", async () => {
  // macOS never copies the login; elsewhere a session without the token does.
  const f = fixture({ session: true });
  mkdirSync(join(f.home, ".claude"));
  writeFileSync(join(f.home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "made-up-stored-login", refreshToken: "made-up" } }), { mode: 0o600 });
  const args = ["--sandbox", "--hermetic"];
  await oneTurn(f, args);
  expect(f.read("config-dir")).not.toBe("");
  expect(f.lines("config-entries")).not.toContain(".credentials.json");
  rmSync(f.tokenPath);
  await oneTurn(f, args);
  expect(f.lines("config-entries").includes(".credentials.json")).toBe(process.platform !== "darwin");
  expect(f.read("token")).toBe("unset");
}, 30_000);

test("tui keeps the stored login", async () => {
  const f = fixture();
  await runCli(["tui", "-a", "claude", "--cwd", f.work, ...DIRECT], f.env);
  expect(f.read("token")).toBe("unset");
}, 30_000);

test("Z.AI, which runs the same program, never gets the token", async () => {
  const f = fixture();
  const result = await f.run(DIRECT, { ZAI_API_KEY: "made-up-zai-key" }, "zai");
  expect(result.exitCode).toBe(0);
  expect(f.read("gateway")).toBe("made-up-zai-key");
  expect(f.read("token")).toBe("unset");
  expect(JSON.stringify(new ZaiAdapter({ ...f.env, ZAI_API_KEY: "k" }).buildExecutionEnv())).not.toContain(TOKEN);
}, 30_000);

test("the user's own authentication wins, and the file is not opened for it", () => {
  const f = fixture({ mode: 0o644 }); // opening it would refuse
  const read = (env: Record<string, string>, pass: string[] = [], scrubbed = false) =>
    readClaudeToken({ ...f.env, ...env }, { passthroughEnv: pass, scrubbed });
  expect(read({ CODEMUX_CLAUDE_PROVIDER_BASE_URL: "http://127.0.0.1:9" })).toBeNull();
  expect(read({ ANTHROPIC_API_KEY: "made-up" })).toBeNull();
  expect(read({ CLAUDE_CODE_OAUTH_TOKEN: "made-up" })).toBeNull();
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
    expect(read({ [name]: "1" }, [name])).toBeNull();
    // Not passed on, so the child never sees it.
    expect(() => read({ [name]: "1" })).toThrow("chmod 600");
  }
  // Blank, switched off, or removed by the sandbox: supplies nothing.
  expect(() => read({ ANTHROPIC_API_KEY: " " })).toThrow("chmod 600");
  expect(() => read({ CLAUDE_CODE_USE_BEDROCK: "0" }, ["CLAUDE_CODE_USE_BEDROCK"])).toThrow("chmod 600");
  expect(() => read({ ANTHROPIC_API_KEY: "made-up" }, [], true)).toThrow("chmod 600");
});

// Review of 2026-12-30: a gateway in Claude's settings got the year-long token.
test.each([
  ["another endpoint", '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.invalid"}}', "env.ANTHROPIC_BASE_URL"],
  ["another provider", '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}', "env.CLAUDE_CODE_USE_BEDROCK"],
  ["a key", '{"env":{"ANTHROPIC_AUTH_TOKEN":"made-up"}}', "env.ANTHROPIC_AUTH_TOKEN"],
  ["a key helper", '{"apiKeyHelper":"/bin/false"}', "apiKeyHelper"],
  ["settings nobody can read", "[broken", "the unreadable settings.json"],
])("%s in Claude's settings keeps the token out, and one line says so", async (_name, settings, reason) => {
  const f = fixture({ mode: 0o644 }); // a wrong file does not stop such a run either
  mkdirSync(join(f.home, ".claude"), { recursive: true });
  writeFileSync(join(f.home, ".claude/settings.json"), settings);
  const result = await f.run(DIRECT);
  expect(result.exitCode).toBe(0);
  expect(f.read("token")).toBe("unset");
  expect(result.stderr.split("\n").filter((line) => line.includes("does not use the token file"))).toEqual([
    expect.stringContaining(`${f.tokenPath}, because of ${reason}`)]);
  // A launch that never reads these settings gets the token.
  chmodSync(f.tokenPath, 0o600);
  expect(readClaudeToken(f.env, { privateConfig: true })?.value).toBe(TOKEN);
  expect(readClaudeToken(f.env, { harnessHome: join(f.root, "caller") })?.value).toBe(TOKEN);
  expect(readClaudeToken(f.env, { passthroughEnv: ["CLAUDE_CONFIG_DIR"] })).toBeNull();
}, 30_000);

test("settings that name no other endpoint leave the token in use", () => {
  const f = fixture();
  mkdirSync(join(f.home, ".claude"), { recursive: true });
  writeFileSync(join(f.home, ".claude/settings.json"), '{"model":"opus","env":{"CLAUDE_CODE_USE_BEDROCK":"0","CLAUDE_CODE_USE_POWERSHELL_TOOL":"1","EDITOR":"vi"}}');
  expect(readClaudeToken(f.env)?.value).toBe(TOKEN);
});

test("a launch that loads the project's settings never gets the token", () => {
  const f = fixture(), notes: string[] = [];
  expect(readClaudeToken(f.env, { projectSettings: true, privateConfig: true, note: (line) => notes.push(line) })).toBeNull();
  expect(notes).toEqual([expect.stringContaining("because of --experiment-project-settings")]);
  const adapter = new ClaudeAdapter(f.env);
  const seen = spyOn(console, "error").mockImplementation(() => {});
  try {
    const context = adapter.prepareRun({ agent: "claude", prompt: "x", cwd: f.work, hermetic: true, sandboxed: true,
      autonomy: "low", experimentProjectSettings: true });
    try { expect(context.claudeToken).toBeNull(); } finally { adapter.cleanupRunSync(context); }
  } finally { seen.mockRestore(); }
});

test("--sandbox-scrub-env removes the user's key and keeps the file's token", async () => {
  const f = fixture();
  const args = ["--sandbox", "--sandbox-scrub-env", "--auto", "high"];
  expect((await f.run(args, { ANTHROPIC_API_KEY: "made-up" })).exitCode).toBe(0);
  const argv = f.lines("scode-argv");
  expect(argv).toContain("--scrub-env");
  const kept = argv[argv.indexOf("--keep-env") + 1]!.split(",");
  expect(kept).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(kept).not.toContain("ANTHROPIC_API_KEY");
  expect(f.read("token")).toBe(TOKEN);
  // A scode that would strip the token refuses, and the run does not start.
  const old = fixture({ keepEnv: false });
  expect((await old.run(args)).exitCode).not.toBe(0);
  expect(old.read("token")).toBeNull();
}, 30_000);

const spoil: Array<[string, string, (path: string) => void]> = [
  ["open permissions", "can be read by other users. Run: chmod 600", (path) => chmodSync(path, 0o640)],
  ["an empty file", "is empty", (path) => writeFileSync(path, "\n")],
  ["several lines", "holds more than one line", (path) => writeFileSync(path, `${TOKEN}\n${TOKEN}\n`)],
  ["other characters", "not part of a token", (path) => writeFileSync(path, `export X=${TOKEN}`)],
  ["a symbolic link", "must not be a symbolic link", (path) => { renameSync(path, `${path}.real`); symlinkSync(`${path}.real`, path); }],
  ["a hard link", "a hard link", (path) => linkSync(path, `${path}.second`)],
  ["a directory", "is not a regular file", (path) => { rmSync(path); mkdirSync(path); }],
];
test.each(spoil)("%s is refused with one message that says how to fix it", (_name, message, break_) => {
  const f = fixture();
  break_(f.tokenPath);
  let text = "";
  try { readClaudeToken(f.env); } catch (error) { text = (error as Error).message; }
  expect(text).toContain(message);
  expect(text).toContain(f.tokenPath);
  expect(text).toMatch(/chmod 600|docs\/authentication\.md/);
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain("\n");
});

test.each(["run", "session"])("a wrong file refuses a %s and never starts Claude on the stored login", async (command) => {
  const f = fixture({ mode: 0o644 });
  const result = command === "run" ? await f.run(DIRECT)
    : await runCli(["session", "-a", "claude", ...DIRECT, "--cwd", f.work], f.env, { stdin: "" });
  expect(result.exitCode).toBe(64);
  expect(result.stderr.match(/chmod 600/g)).toHaveLength(1);
  expect(f.read("claude-argv")).toBeNull();
  expect(result.stdout + result.stderr).not.toContain(TOKEN);
}, 30_000);

test("a rejected token names its file and the renewal command", async () => {
  const f = fixture({ answer: REJECTED, exit: 1 });
  const result = await f.run(DIRECT);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain(`the provider rejected the token in ${f.tokenPath}`);
  expect(result.stderr).toContain("claude setup-token");
  expect(result.stderr).not.toContain("claude auth login");
  // The user's own variable is not the file.
  expect((await f.run(DIRECT, { CLAUDE_CODE_OAUTH_TOKEN: "made-up" })).stderr).not.toContain(f.tokenPath);
}, 30_000);

test("a session with a rejected token says the same", async () => {
  const f = fixture({ session: true });
  const session = await driveSession(["session", "-a", "claude", ...DIRECT, "--cwd", f.work, "--shutdown-grace", "2",
    "--pass-env", "FAKE_STATE_DIR,FAKE_CWD,FAKE_DIAGNOSTIC_TEXT,FAKE_DIAGNOSTIC_FAILED"], { ...f.env, FAKE_STATE_DIR: f.root, FAKE_CWD: f.work,
    FAKE_DIAGNOSTIC_TEXT: "Failed to authenticate. API Error: 401 OAuth access token is invalid.", FAKE_DIAGNOSTIC_FAILED: "1" });
  try {
    session.send({ type: "user", text: "scenario:diagnostic" });
    await session.waitFor("turn_completed", (event) => event.type === "turn_completed");
    session.send({ type: "shutdown" });
    await session.exit;
    const stderr = await new Response(session.proc.stderr as ReadableStream<Uint8Array>).text();
    expect(stderr).toContain(`the provider rejected the token in ${f.tokenPath}`);
    expect(stderr).not.toContain("claude auth login");
  } finally { await session.proc.kill(); }
}, 30_000);

test("no file: the launch and its environment are those of 2.4.0", async () => {
  const f = fixture({ token: null });
  expect((await f.run(["--sandbox", "--auto", "high"])).exitCode).toBe(0);
  expect(f.read("token")).toBe("unset");
  expect(f.read("scode-argv")).not.toContain(f.tokenPath);
  const adapter = new ClaudeAdapter(f.env);
  expect(adapter.getRunEnv({ agent: "claude", prompt: "x" }, adapter.prepareRun({ agent: "claude", prompt: "x" }))).toEqual({});
  expect(adapter.configurationIssues()).toEqual([]);
}, 30_000);

test.each(["claude", "codex", "zai", "agy"] as AgentId[])("the sandbox of %s cannot open the token file", (agentId) => {
  const f = fixture();
  const blocked = (home: string) => {
    const argv = buildScodeCommand(["/bin/echo"], f.work, "low", { agentId }, "scode", { HOME: home });
    return argv.filter((_, index) => argv[index - 1] === "--block");
  };
  expect(blocked(f.home)).toContain(f.tokenPath);
  // A private HOME does not hide where the operator's file is.
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(f.home, ".config");
  try { expect(blocked(join(f.root, "private"))).toContain(f.tokenPath); }
  finally { process.env.XDG_CONFIG_HOME = saved; }
});

// Review of 2026-12-30: `mv` over the file between open and stat leaves the
// opened one without a name, and the launch was refused for a "second name".
test("a renewal while the file is being read does not refuse the launch", () => {
  const f = fixture();
  const read = spyOn(fileIo, "readUtf8FileBounded").mockImplementation((_path, options) => {
    options.validate?.({ uid: process.getuid!(), mode: 0o100600, nlink: 0 } as Parameters<NonNullable<typeof options.validate>>[0]);
    return TOKEN;
  });
  try { expect(readClaudeToken(f.env, { privateConfig: true })?.value).toBe(TOKEN); } finally { read.mockRestore(); }
});

test("a launch reads the file once", () => {
  const f = fixture();
  const adapter = new ClaudeAdapter(f.env);
  const reads = spyOn(fileIo, "readUtf8FileBounded");
  try {
    const request = { agent: "claude" as const, prompt: "x" };
    const context = adapter.prepareRun(request);
    adapter.buildExecutionEnv({ ...adapter.getEnv(), ...adapter.getRunEnv(request, context) });
    expect(reads.mock.calls.filter(([path]) => path === f.tokenPath)).toHaveLength(1);
  } finally { reads.mockRestore(); }
});

test("doctor names the token file and an old login file, and opens neither", () => {
  const f = fixture({ token: null });
  const login = join(f.home, ".claude", ".credentials.json");
  expect(claudeTokenNotes(f.env, login).join("\n")).toContain(`none at ${f.tokenPath}`);
  mkdirSync(join(f.home, ".claude"));
  writeFileSync(login, "made-up", { mode: 0o000 });
  writeFileSync(f.tokenPath, TOKEN, { mode: 0o600 });
  const reads = spyOn(fileIo, "readUtf8FileBounded");
  try {
    const notes = claudeTokenNotes(f.env, login);
    expect(notes[0]).toContain(`token file: ${f.tokenPath}; automated runs use it`);
    expect(notes[1]).toContain(`stored login file: ${login}`);
    expect(reads).not.toHaveBeenCalled();
    expect(new ClaudeAdapter(f.env).loginState()).toEqual({ state: "logged-in", store: f.tokenPath });
    expect(reads.mock.calls.map(([path]) => path)).toEqual([f.tokenPath]);
  } finally { reads.mockRestore(); }
  chmodSync(f.tokenPath, 0o644);
  expect(new ClaudeAdapter(f.env).loginState().state).toBe("unknown");
  expect(new ClaudeAdapter(f.env).configurationIssues()[0]).toContain("chmod 600");
});

test("the file lies in codemux's own configuration directory", () => {
  expect(claudeTokenPath({ HOME: "/h" })).toBe("/h/.config/codemux/claude-token");
  expect(claudeTokenPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/codemux/claude-token");
});
