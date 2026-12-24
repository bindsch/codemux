/** Review round 10, group S: sessions, sandbox homes, and their documents.
 * Fixture trees and synthetic values only; no harness and no model starts. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { getDefaultConfig } from "../src/config.js";
import { HERMETIC_SHADOW_MAX_DIRECTORIES_BELOW, hermeticShadowPaths } from "../src/hermetic-shadow.js";
import { KimiAcpRun } from "../src/kimi-acp-run.js";
import { settleKimiAcpSession, type KimiAcpSettleResult } from "../src/kimi-acp-settle.js";
import { agentsSupporting } from "../src/parity/index.js";
import { RUN_REASONS } from "../src/parity/reasons-run.js";
import { qwenSessionStrictHomePath, qwenUsesApiKey } from "../src/qwen-strict-home.js";
import type { SandboxOptions } from "../src/sandbox.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { resolveSessionRequest, type SessionCommandOptions } from "../src/session/cli-request.js";
import { qwenResumeSessionHome } from "../src/session/cli-resume.js";
import { createDroidDriverProfile, DROID_DRIVER_PROFILE } from "../src/session/droid-driver.js";
import { createOpenhandsDriverProfile } from "../src/session/openhands-driver.js";
import { PI_DENY_EXTENSION, openPiDenyDirectory } from "../src/session/pi-deny.js";
import { MAX_ID_CHARS } from "../src/session/protocol.js";
import { forgetNativeSession, isNativeSessionId, readNativeSession, writeNativeSession } from "../src/session/registry/native-ids.js";
import type { AgentId, RunRequest, RunResult } from "../src/types.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";
import { refusingCall } from "./helpers/session-cli-hermetic.js";
import { nativeIds, nativeIdsFile, seedNativeIds } from "./helpers/session-registry.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review10-s-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };
const file = (path: string, text = "x"): string => { dir(dirname(path)); writeFileSync(path, text); return path; };
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";

describe("S1: a deny session carries no MCP server", () => {
  const withServer = agentsSupporting("session.playwright-mcp");
  test.each(Object.keys(SESSION_AGENTS) as AgentId[])("%s refuses --permission-policy deny with --enable-playwright-mcp", (agent) => {
    for (const hermetic of [false, true]) {
      const refused = refusingCall(() => resolveSessionRequest({ agent, sandbox: true, auto: "high", cwd: dir(join(root, "s1")),
        enablePlaywrightMcp: true, permissionPolicy: "deny", hermetic } as SessionCommandOptions, getDefaultConfig()));
      expect(refused.code).toBe(64);
      expect(refused.value).toBeUndefined();
      expect(refused.message).toContain(withServer.includes(agent)
        ? "--permission-policy deny cannot be combined with --enable-playwright-mcp"
        : "--enable-playwright-mcp is not implemented");
    }
  });

  test("a droid deny turn does not add the Playwright tools back", () => {
    const input = { text: "p", sessionId: ID, firstTurn: false, hermeticHome: null, autonomy: "high" as const, cwd: "/work" };
    const plain = DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, playwrightMcp: true } as never);
    const denied = DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, playwrightMcp: true, denyPolicy: true } as never);
    expect(plain).toContain("MCP:playwright");
    expect(denied).not.toContain("--add-tools");
    expect(denied).not.toContain("MCP:playwright");
    expect(denied.slice(denied.indexOf("--only-tools"), denied.indexOf("--only-tools") + 2)).toEqual(["--only-tools", "ToolSearch"]);
  });
});

test("S2: a resumed strict or project-settings Qwen session names the home its transcript is in", () => {
  const base = { brandHome: "/h/.qwen", sessionId: ID, sandboxed: true, projectSettings: false, strict: false };
  const home = qwenSessionStrictHomePath("/h/.qwen", ID);
  expect(qwenResumeSessionHome({ ...base, projectSettings: true })).toBe(home);
  expect(qwenResumeSessionHome({ ...base, strict: true })).toBe(home);
  // A plain session keeps no home, and without the sandbox no private home is opened.
  expect(qwenResumeSessionHome(base)).toBeNull();
  expect(qwenResumeSessionHome({ ...base, projectSettings: true, sandboxed: false })).toBeNull();
});

describe("S3: Qwen API-key detection reads the child's environment", () => {
  const login = JSON.stringify({ access_token: "fixture-access", token_type: "Bearer", refresh_token: "fixture-refresh", expiry_date: Date.now() + 3_600_000 });
  const trio = { OPENAI_API_KEY: "synthetic-key", OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_MODEL: "fixture-model" };
  let count = 0;
  const strictRun = (environment: NodeJS.ProcessEnv, passthroughEnv?: string[]): boolean => {
    const home = dir(join(root, `qwen-${count += 1}`, ".qwen"));
    writeFileSync(join(home, "oauth_creds.json"), login);
    const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: dirname(home), QWEN_HOME: home, PATH: "/usr/bin:/bin", ...environment });
    const request = { agent: "qwen", prompt: "hi", autonomy: "read-only", sandboxed: true, cwd: root, passthroughEnv } as RunRequest;
    const context = qwen.prepareRun(request, "standard", { strict: true } as SandboxOptions);
    const copied = existsSync(join(context.qwenStrictHome!.home, "oauth_creds.json"));
    qwen.cleanupRunSync(context);
    return copied;
  };

  test("QWEN_MODEL completes the trio as OPENAI_MODEL does", () => {
    expect(qwenUsesApiKey({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "u", QWEN_MODEL: "m" })).toBe(true);
    expect(qwenUsesApiKey({ OPENAI_API_KEY: "k", QWEN_MODEL: "m" })).toBe(false);
    expect(qwenUsesApiKey({ OPENAI_BASE_URL: "u", QWEN_MODEL: "m" })).toBe(false);
  });

  test("a parent trio the child does not receive leaves the OAuth login in the private home", () => {
    // Only the key passes the environment filter: the child cannot select API-key authentication.
    expect(strictRun(trio)).toBe(true);
    // With the two other names passed through, the child has the trio and needs no login.
    expect(strictRun(trio, ["OPENAI_BASE_URL", "OPENAI_MODEL"])).toBe(false);
    expect(strictRun({ ...trio, OPENAI_MODEL: undefined, QWEN_MODEL: "fixture-model" }, ["OPENAI_BASE_URL", "QWEN_MODEL"])).toBe(false);
    expect(strictRun({})).toBe(true);
  });
});

describe("S4: the native-session file never blocks a new session", () => {
  let count = 0;
  const registry = (): string => join(dir(join(root, `native-${count += 1}`)), "live-sessions.json");
  const live = new Set(["good", "bad", "new"]);

  test("an invalid entry refuses its own session and no other", () => {
    const path = registry();
    seedNativeIds(path, { good: { cwd: "/a", native_id: "n-1" }, bad: { cwd: "" } });
    expect(readNativeSession(path, "good")).toEqual({ ok: true, entry: { cwd: "/a", native_id: "n-1" } });
    expect(readNativeSession(path, "absent")).toEqual({ ok: true, entry: null });
    const bad = readNativeSession(path, "bad");
    expect(bad.ok).toBe(false);
    expect(bad.ok ? "" : bad.error).toContain("invalid entry for session bad");
    // A new session of a harness with entries starts; another session's entries stay as written.
    expect(forgetNativeSession(path, { id: "new", agent: "goose" }, [...live].map((id) => ({ id })))).toBeNull();
    expect(writeNativeSession(path, "new", { cwd: "/c" }, live)).toBeNull();
    expect(nativeIds(path)).toEqual({ good: { cwd: "/a", native_id: "n-1" }, bad: { cwd: "" }, new: { cwd: "/c" } });
    // A new session under the bad entry's id replaces it.
    expect(forgetNativeSession(path, { id: "bad", agent: "droid" }, [...live].map((id) => ({ id })))).toBeNull();
    expect(nativeIds(path)).toEqual({ good: { cwd: "/a", native_id: "n-1" }, new: { cwd: "/c" } });
  });

  test.each([["not JSON", "{not json"], ["another shape", '{"sessions":[]}']])("a file that is %s is moved aside by the next new session", (_name, text) => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), text);
    expect(readNativeSession(path, "good").ok).toBe(false);
    expect(forgetNativeSession(path, { id: "new", agent: "pi" }, [{ id: "new" }])).toBeNull();
    const kept = readdirSync(dirname(path)).filter((name) => name.startsWith("session-native-ids.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dirname(path), kept[0]!), "utf8")).toBe(text);
    expect(existsSync(nativeIdsFile(path))).toBe(false);
    expect(readNativeSession(path, "good")).toEqual({ ok: true, entry: null });
    expect(writeNativeSession(path, "new", { cwd: "/c" }, live)).toBeNull();
    expect(nativeIds(path)).toEqual({ new: { cwd: "/c" } });
  });

  test("the writer refuses a native id the reader would refuse", () => {
    const path = registry();
    expect(isNativeSessionId("a".repeat(MAX_ID_CHARS))).toBe(true);
    expect(isNativeSessionId("a".repeat(MAX_ID_CHARS + 1))).toBe(false);
    expect(writeNativeSession(path, "good", { cwd: "/a", native_id: "a".repeat(MAX_ID_CHARS + 1) }, live)).toContain("cannot record this session");
    expect(existsSync(nativeIdsFile(path))).toBe(false);
    expect(writeNativeSession(path, "good", { cwd: "/a", native_id: "a".repeat(MAX_ID_CHARS) }, live)).toBeNull();
    expect(readNativeSession(path, "good").ok).toBe(true);
  });
});

test("S5: each pi deny session writes its extension in a directory of its own beside the registry", () => {
  const state = dir(join(root, "pi-state"));
  const agentDir = dir(join(root, "pi-home", ".pi", "agent"));
  const first = openPiDenyDirectory(join(state, "live-sessions.json"));
  const second = openPiDenyDirectory(join(state, "live-sessions.json"));
  try {
    expect(first.directory).not.toBe(second.directory);
    for (const session of [first, second]) {
      expect(dirname(session.directory)).toBe(join(state, "pi-deny"));
      expect(lstatSync(session.directory).mode & 0o777).toBe(0o700);
      const path = session.write();
      expect(path.startsWith(`${session.directory}/`)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(PI_DENY_EXTENSION);
      // Written again before every turn.
      expect(session.write()).toBe(path);
    }
    // Nothing lands in pi's agent directory, which every sandboxed pi run can write.
    expect(readdirSync(agentDir)).toEqual([]);
  } finally {
    first.remove();
    second.remove();
  }
  expect(readdirSync(join(state, "pi-deny"))).toEqual([]);
});

test("S6: an empty .git file in a subdirectory does not end the walk below the Git root", () => {
  const top = dir(join(root, "shadow-git"));
  dir(join(top, ".git"));
  const above = file(join(root, "AGENTS.md"));
  const instructions = file(join(top, "AGENTS.md"));
  file(join(top, "sub", ".git"), "");
  const cwd = dir(join(top, "sub", "deep"));
  expect(hermeticShadowPaths("kimi", cwd)).toEqual([instructions]);
  // A gitdir pointer file is a root, as Kimi reads one.
  file(join(top, "sub", ".git"), "gitdir: ../.git/worktrees/sub\n");
  expect(hermeticShadowPaths("kimi", cwd)).toEqual([]);
  rmSync(above);
});

test("S7: a hermetic Gemini run hides GEMINI.md files below the working directory", () => {
  const top = dir(join(root, "shadow-gemini"));
  dir(join(top, ".git"));
  const cwd = dir(join(top, "work"));
  const own = file(join(cwd, "GEMINI.md"));
  const below = [file(join(cwd, "a", "GEMINI.md")), file(join(cwd, "a", "b", "c", "GEMINI.md"))];
  file(join(cwd, ".git", "GEMINI.md"));
  file(join(cwd, "a", "notes.md"));
  expect(hermeticShadowPaths("gemini", cwd).sort()).toEqual([own, ...below].sort());
  // Only Gemini loads a subdirectory's context file on access.
  file(join(cwd, "a", "AGENTS.md"));
  expect(hermeticShadowPaths("kimi", cwd)).toEqual([]);
  expect(HERMETIC_SHADOW_MAX_DIRECTORIES_BELOW).toBe(5000);
});

describe("S8: the Kimi ACP wait after the first turn", () => {
  const TASK = "bash-xodq4ppy";
  const step = (turnId: string, text: string) =>
    ({ type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId, step: 1, part: { type: "text", text } } });
  // The record order of the live session of 2026-12-11, text replaced.
  const FIRST = [
    { type: "turn.prompt", agentId: "main", turnId: 0, trigger: "normal", origin: { kind: "user" } },
    { type: "task.started", agentId: "main", info: { taskId: TASK, pid: 2 ** 22 + 1 } },
    step("0", "first"),
    { type: "turn.ended", agentId: "main", turnId: 0, reason: "completed" },
    { type: "task.terminated", agentId: "main", info: { taskId: TASK, status: "completed" } },
  ];
  const STEERED = [
    { type: "turn.prompt", agentId: "main", turnId: 1, trigger: "notify", origin: { kind: "task", taskId: TASK, status: "completed" } },
    step("1", "after"),
    { type: "turn.ended", agentId: "main", turnId: 1, reason: "completed" },
  ];
  let count = 0;
  const kimiHome = (records: unknown[]): { home: string; wire: string } => {
    const home = dir(join(root, `kimi-${count += 1}`, ".kimi-code"));
    const wire = file(join(home, "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl"),
      records.map((record) => JSON.stringify(record) + "\n").join(""));
    return { home, wire };
  };
  const policy = { mode: "steer" as const, ceilingMs: 2 ** 31 - 1, maxTurns: 100_000 };
  const settle = (home: string, steerGraceMs: number) => new Promise<{ result: KimiAcpSettleResult; ms: number }>((resolve) => {
    const started = Date.now();
    settleKimiAcpSession(home, KIMI_STREAM_SESSION, policy, (result) => resolve({ result, ms: Date.now() - started }), 20, undefined, steerGraceMs);
  });

  test("a steered turn that starts later than one poll after the task's record is waited for", async () => {
    const { home, wire } = kimiHome(FIRST);
    // The live gap was 272 ms; the poll here is 20 ms.
    setTimeout(() => writeFileSync(wire, [...FIRST, ...STEERED].map((record) => JSON.stringify(record) + "\n").join("")), 300);
    const done = await settle(home, 5000);
    expect(done.result).toEqual({ texts: ["after"] });
    expect(done.ms).toBeGreaterThanOrEqual(300);
    expect(done.ms).toBeLessThan(4000);
  });

  test("a completion that steers no turn holds the session for the grace and no longer", async () => {
    const done = await settle(kimiHome(FIRST).home, 200);
    expect(done.result).toEqual({ texts: [] });
    expect(done.ms).toBeGreaterThanOrEqual(200);
    expect(done.ms).toBeLessThan(3000);
  });

  test("a wait cut short is reported, and the run still completes", async () => {
    const { home } = kimiHome(FIRST.slice(0, 4));
    const warnings: string[] = [];
    const sink = new KimiAcpRun("p", undefined, 5000, { kimiHome: home, policy: { ...policy, ceilingMs: 0 }, pollMs: 20, warn: (message) => warnings.push(message) });
    const ended = new Promise<void>((resolve) => {
      sink.start((line) => {
        const request = JSON.parse(line) as { id?: number; method?: string };
        if (request.id === undefined) return;
        const result = request.method === "session/new" ? { sessionId: KIMI_STREAM_SESSION }
          : request.method === "session/prompt" ? { stopReason: "end_turn" } : {};
        queueMicrotask(() => sink.push(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
      }, resolve, () => {}, root);
    });
    await ended;
    expect(warnings).toEqual(["kimi acp background wait ceiling reached (0s), finishing"]);
    expect(sink.finish()).toContain("session.resume_hint");
  });

  test("the limitation's evidence records the live rerun", () => {
    const evidence = JSON.stringify(RUN_REASONS.kimiStdin);
    expect(evidence).toContain("Rerun live on 2026-12-11");
    expect(evidence).toContain("272 ms");
    expect(evidence).not.toContain("afterSinkEnd now stops it, fixture-tested, not yet rerun live");
  });
});

test("S9: two droid or openhands profiles keep their turn state apart", () => {
  // Droid: one driver's forked turn does not make another driver read a fork id.
  const home = dir(join(root, "droid-home"));
  const input = { text: "p", sessionId: ID, firstTurn: false, hermeticHome: home, autonomy: "high" as const, cwd: "/work" };
  const forking = createDroidDriverProfile(), other = createDroidDriverProfile();
  expect(forking.buildTurnCommand(input as never)).toContain("--fork");
  const stream = `${JSON.stringify({ type: "completion", session_id: "2c91a970-7a85-421e-b9d0-09b06665b637" })}\n`;
  expect(forking.forkedSessionId!(stream)).toBe("2c91a970-7a85-421e-b9d0-09b06665b637");
  expect(other.forkedSessionId!(stream)).toBeNull();
  expect(createDroidDriverProfile()).not.toBe(createDroidDriverProfile());
  expect(createOpenhandsDriverProfile()).not.toBe(createOpenhandsDriverProfile());
});

test("S10: a plain OpenHands --tools none run that ran an action reports the conversation's usage", () => {
  const home = dir(join(root, "openhands-home"));
  const conversation = "0f8fad5bd9cb469fa16570867728950e";
  file(join(home, ".openhands", "conversations", conversation, "base_state.json"), JSON.stringify({
    stats: { usage_to_metrics: { agent: { accumulated_token_usage: { prompt_tokens: 120, completion_tokens: 30, cache_read_tokens: 20, cache_write_tokens: 0 } } } },
  }));
  const stdout = [
    JSON.stringify({ kind: "ActionEvent", source: "agent", tool_name: "terminal", action: { kind: "TerminalAction", command: "ls" } }),
    JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "done" }] } }),
    `Conversation ID: ${conversation}`,
  ].join("\n");
  const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin" } as never);
  const request = { agent: "openhands", prompt: "p", tools: "none", hermetic: true, sandboxed: true } as RunRequest;
  const result = adapter.processRunResult({ success: true, exitCode: 0, stdout: `${stdout}\n`, stderr: "", durationMs: 1 } as RunResult,
    request, { openhandsHermeticHome: { home } } as never);
  expect(result.success).toBe(false);
  expect(result.stderr).toContain("in a --tools none run");
  expect(result.usage).toMatchObject({ input_tokens: 100, output_tokens: 30, cached_input_tokens: 20, total_tokens: 150 });
});

describe("S11: documents", () => {
  const read = (name: string): string => readFileSync(join(import.meta.dir, "..", name), "utf8");
  test("OpenHands experiment runs are described as supported", () => {
    expect(read("docs/experiment-mcp.md")).not.toContain("It refuses experiment runs and checks");
  });
  test("no AWS or condenser refusal is claimed for a plain OpenHands --tools none run", () => {
    expect(read("docs/isolation.md")).not.toContain("authenticates with AWS secret fields, or when its condenser uses a different key");
  });
  test("the CLI table names every harness whose experiment run needs a provider override", () => {
    expect(read("docs/cli.md")).toContain("`aider`, `droid`, `goose`, and `openhands` also require a provider override");
  });
  test("the changelog names Gemini and OpenHands --effort once", () => {
    expect(read("CHANGELOG.md").split("\n").filter((line) => line.startsWith("- `--effort` on Gemini (`low`, `medium`, `high`) and OpenHands"))).toHaveLength(1);
  });
  test("each turn-driver method keeps its own comment", () => {
    const source = read("src/session/turn-driver.ts");
    expect(source).not.toMatch(/\*\/\n\s*\/\*\* A resumed turn that ran as a fork/);
    expect(source).toMatch(/untrackable\. \*\/\n\s*private completeInterruptedTurn\(/);
  });
});
