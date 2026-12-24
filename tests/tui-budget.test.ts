/** `codemux tui --max-budget-usd` on Claude Code, Z.AI, Pi and Cursor
 * (src/tui-budget.ts), and Droid's context cap on a TUI launch. One test
 * per harness and carrier. Fixtures only; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { claudeRecordedRequest, claudeRecordedSpend, ClaudeRecordBudget, recordBudgetLines } from "../src/claude-record-budget.js";
import { cursorChatCost, cursorChatDirectories, cursorProjectFolders, CursorRecordBudget } from "../src/cursor-record-budget.js";
import { installPiBudgetExtension } from "../src/pi-budget-extension.js";
import { piBudgetLines, piEvidenceReading } from "../src/pi-launch-budget.js";
import { guardedWait, stopGuardedChildren } from "../src/process-guarded-wait.js";
import { processTableReadable } from "../src/process-table.js";
import { openTuiMeter, type TuiMeter, type TuiMeterInput } from "../src/tui-meter.js";
import { TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";
import { cursorReasoningBlob, cursorStateBlob, cursorSystemBlob, writeCursorChat } from "./helpers/cursor-chat.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-tui-budget-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const open: TuiMeter[] = [];
const tried = process.env[TRY_UNPROVEN_ENV];
/** The TUI spend-limit carriers that still wait for a live run. */
const TUI_UNPROVEN = ["pi"];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.end();
  if (tried === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = tried;
});
let homes = 0;
const home = (): string => { const path = join(root, `home-${homes++}`); mkdirSync(path, { recursive: true }); return path; };
const input = (extra: Partial<TuiMeterInput> = {}): TuiMeterInput => ({ model: undefined, maxBudgetUsd: 1, networkRestricted: false, printOnly: false, ...extra });
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;

const assistant = (id: string, model: string, usage: Record<string, number>): string =>
  `${JSON.stringify({ type: "assistant", sessionId: "s", message: { id, model, role: "assistant", usage } })}\n`;
const MODEL = "claude-opus-5"; // 5 USD per million input tokens, 25 per million output tokens

describe("claude: the conversation records keep a TUI launch's spend limit", () => {
  test("a record line is one request: the last line of a message id counts, and placeholders and other lines do not", () => {
    expect(claudeRecordedRequest('{"type":"user","message":{"role":"user","usage":{}}}')).toBeNull();
    expect(claudeRecordedRequest(assistant("m1", "<synthetic>", { input_tokens: 0, output_tokens: 0 }))).toBeNull();
    expect(claudeRecordedRequest("not json \"usage\"")).toBeNull();
    const found = claudeRecordedRequest(assistant("m1", MODEL, { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 }))!;
    expect(found).toEqual({ id: "m1", request: { model: MODEL, input: 10, cacheRead: 20, cacheWrite: 30, output: 40 } });
    expect(claudeRecordedSpend([{ model: MODEL, input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 }])).toEqual({ spentUsd: 5, requests: 1, unpriced: null });
    expect(claudeRecordedSpend([{ model: "no-such-model", input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }]).unpriced).toBe("no-such-model");
  });

  test("records that appear after the launch began are read, with their subagent records; one that existed before is not", () => {
    const project = join(home(), "projects", "-work");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "old.jsonl"), assistant("m0", MODEL, { input_tokens: 1_000_000, output_tokens: 0 }));
    let stops = 0;
    const monitor = new ClaudeRecordBudget(project, 12, () => { stops += 1; });
    appendFileSync(join(project, "old.jsonl"), assistant("m9", MODEL, { input_tokens: 1_000_000, output_tokens: 0 }));
    writeFileSync(join(project, "new.jsonl"), assistant("m1", MODEL, { input_tokens: 1_000_000, output_tokens: 1 }) +
      assistant("m1", MODEL, { input_tokens: 1_000_000, output_tokens: 0 }) + assistant("m2", MODEL, { input_tokens: 0 }).slice(0, 20));
    monitor.poll();
    expect(monitor.reading()).toEqual({ spentUsd: 5, requests: 1, unpriced: null, stopped: null, unreadable: null });
    expect(stops).toBe(0);
    mkdirSync(join(project, "new", "subagents"), { recursive: true });
    writeFileSync(join(project, "new", "subagents", "agent-1.jsonl"), assistant("m3", MODEL, { input_tokens: 1_000_000, output_tokens: 100_000 }));
    monitor.poll();
    expect(monitor.reading()).toEqual({ spentUsd: 12.5, requests: 2, unpriced: null, stopped: "budget-limit", unreadable: null });
    expect(stops).toBe(1);
    expect(recordBudgetLines("Claude Code's conversation", monitor.end(), 12)).toEqual([
      "codemux: Claude Code's conversation record: 2 model request(s); spent 12.5 of 12 USD at list prices",
      "codemux: the TUI launch reached its spend limit of 12 USD; the TUI was stopped"]);
  });

  test("a request served by a model without a list price stops the launch", () => {
    const project = join(home(), "projects", "-work");
    mkdirSync(project, { recursive: true });
    let stops = 0;
    const monitor = new ClaudeRecordBudget(project, 100, () => { stops += 1; });
    writeFileSync(join(project, "a.jsonl"), assistant("m1", "no-such-model", { input_tokens: 1, output_tokens: 1 }));
    monitor.poll();
    expect([monitor.stopped, stops]).toEqual(["budget-unpriced", 1]);
    expect(recordBudgetLines("Claude Code's conversation", monitor.end(), 100)[1]).toContain("no-such-model, which has no list price");
  });

  test("the launch on Claude Code's own login gets the monitor over its directory's records, and no meter; it has a live run, so nothing asks to try it", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    expect(Object.keys(UNPROVEN_CARRIERS["tui.max-budget-usd"])).not.toContain("claude");
    const own = home(), cwd = join(own, "work dir");
    mkdirSync(cwd, { recursive: true });
    const adapter = getAdapter("claude", { PATH: "", HOME: own }) as ClaudeAdapter;
    const project = adapter.recordProjectDir(cwd, [])!;
    expect(project).toBe(join(own, ".claude", "projects", realpathSync(cwd).replace(/[^A-Za-z0-9]/g, "-")));
    const meter = openTuiMeter(adapter, input({ cwd }))!;
    expect(adapter.tuiExtraArgs).toEqual([]);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBeUndefined();
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "c.jsonl"), assistant("m1", MODEL, { input_tokens: 100_000, output_tokens: 0 }));
    expect(await meter.end()).toEqual(["codemux: Claude Code's conversation record: 1 model request(s); spent 0.5 of 1 USD at list prices"]);
  });

  test("on a provider override the meter stands in front of the endpoint and keeps the limit", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    const env = { PATH: "", HOME: home(), CODEMUX_CLAUDE_PROVIDER_BASE_URL: "http://127.0.0.1:9/anthropic", CODEMUX_CLAUDE_PROVIDER_API_KEY: "synthetic-key",
      CODEMUX_CLAUDE_PROVIDER_MODEL: "model-1", CODEMUX_CLAUDE_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_CLAUDE_PROVIDER_OUTPUT_USD_PER_MTOK: "1" };
    const adapter = getAdapter("claude", env);
    const meter = openTuiMeter(adapter, input())!;
    open.push(meter);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toMatch(LOOPBACK);
    expect((await meter.end())[0]).toBe("codemux: provider meter: 0 model request(s); spent 0 of 1 USD");
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9/anthropic");
  });
});

describe("zai: the provider meter keeps a TUI launch's spend limit", () => {
  const env = (): NodeJS.ProcessEnv => ({ PATH: "", HOME: home(), ZAI_API_KEY: "synthetic-zai-key-0123456789", CODEMUX_ZAI_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_ZAI_PROVIDER_OUTPUT_USD_PER_MTOK: "1" });

  test("on Z.AI's own key the launch's ANTHROPIC_BASE_URL is the meter's, for the launch only; it has a live run, so nothing asks to try it", async () => {
    expect(Object.keys(UNPROVEN_CARRIERS["tui.max-budget-usd"]).sort()).toEqual(TUI_UNPROVEN);
    delete process.env[TRY_UNPROVEN_ENV];
    const adapter = getAdapter("zai", env());
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
    const meter = openTuiMeter(adapter, input())!;
    open.push(meter);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toMatch(LOOPBACK);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toEndWith("/api/anthropic");
    const lines = await meter.end();
    expect(lines).toEqual(["codemux: provider meter: 0 model request(s); spent 0 of 1 USD", "codemux: no model request passed through the provider meter, so the spend limit was not kept"]);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
  });

  test("a run on Z.AI's own key gets no meter: the harness's own flag keeps its limit", () => {
    const adapter = getAdapter("zai", env()).forMeteredCommand();
    expect(adapter.defaultRouteUpstream({ agent: "zai", prompt: "x", maxBudgetUsd: 1 })).toBeNull();
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
  });
});

describe("pi: the budget extension keeps a TUI launch's spend limit", () => {
  test("the carrier has no live run yet: the launch is refused until it asks to try it", () => {
    delete process.env[TRY_UNPROVEN_ENV];
    expect(() => openTuiMeter(getAdapter("pi", { PATH: "", HOME: home() }), input())).toThrow("--max-budget-usd is not supported on tui for pi: the carrier is implemented");
  });

  test("the launch loads the run's extension, and its evidence is the launch's reading", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const own = home();
    const adapter = getAdapter("pi", { PATH: "", HOME: own });
    const meter = openTuiMeter(adapter, input({ maxBudgetUsd: 2 }))!;
    const [flag, path] = adapter.tuiExtraArgs;
    expect(flag).toBe("--extension");
    expect(path).toStartWith(join(own, ".pi", "agent"));
    const source = readFileSync(path!, "utf8");
    expect(source).toContain("limit:2, spent:0,");
    const evidence = /appendFileSync\("([^"]+)"/.exec(source)![1]!;
    appendFileSync(evidence, `${JSON.stringify({ kind: "installed", limit: 2 })}\n${JSON.stringify({ kind: "charge", total: 0.75, status: "active" })}\n`);
    expect((await meter.end()).slice(1)).toEqual(["codemux: pi budget: 1 charged request(s); spent 0.75 of 2 USD at Pi's own prices"]);
    expect(adapter.tuiExtraArgs).toEqual([]);
    expect(existsSync(path!)).toBe(false);
  });

  test("the evidence reading: the last total, an exhausted limit, and a failure the extension recorded", () => {
    const lines = (...records: object[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join("");
    expect(piEvidenceReading("", 1, 0.25)).toEqual({ spentUsd: 0.25, charges: 0, exhausted: false, failure: null });
    const done = piEvidenceReading(lines({ kind: "installed", limit: 1 }, { kind: "request" }, { kind: "charge", total: 0.6 }, { kind: "charge", total: 1.2 }, { kind: "blocked" }), 1);
    expect(done).toEqual({ spentUsd: 1.2, charges: 2, exhausted: true, failure: null });
    expect(piBudgetLines(done, 1, "TUI launch")[1]).toBe("codemux: the TUI launch reached its spend limit of 1 USD; Pi sends no further model request");
    const failed = piEvidenceReading(lines({ kind: "failure", message: "Pi budget cannot verify native model pricing" }), 1);
    expect(piBudgetLines(failed, 1, "session")[1]).toBe("codemux: the spend limit could not be kept: Pi budget cannot verify native model pricing");
  });

  test("an extension that starts at or past the limit aborts the first request; one below it charges from there", () => {
    const run = (spent: number) => {
      const handlers = new Map<string, (event: unknown, context: { model?: unknown; abort(): void }) => unknown>();
      const records: Array<{ kind: string; total?: number }> = [];
      installPiBudgetExtension({ on: (name, handler) => { handlers.set(name, handler as never); } }, { limit: 1, spent, record: (kind, fields) => { records.push({ kind, ...fields }); } });
      let aborted = 0;
      const context = { model: { id: "m", provider: "p", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, abort: () => { aborted += 1; } };
      handlers.get("before_provider_request")!({}, context);
      return { handlers, records, context, aborted: () => aborted };
    };
    const spent = run(1);
    expect(spent.aborted()).toBe(1);
    expect(spent.records.map((record) => record.kind)).toEqual(["installed", "blocked"]);
    const active = run(0.5);
    expect(active.aborted()).toBe(0);
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.3, output: 0.3, cacheRead: 0, cacheWrite: 0, total: 0.6 } };
    active.handlers.get("message_end")!({ message: { role: "assistant", usage } }, active.context);
    expect(active.records.at(-1)).toMatchObject({ kind: "charge", total: 1.1, status: "exhausted" });
    expect(active.aborted()).toBe(1);
  });

  test("a provider override is refused, as on a run", () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const env = { PATH: "", HOME: home(), CODEMUX_PI_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_PI_PROVIDER_API_KEY: "synthetic-key", CODEMUX_PI_PROVIDER_MODEL: "model-1" };
    expect(() => openTuiMeter(getAdapter("pi", env), input())).toThrow("Pi USD budgets require native model prices");
  });
});

describe("cursor: the chat records keep a TUI launch's spend limit", () => {
  const CHAT_A = "11111111-1111-4111-8111-111111111111", CHAT_B = "22222222-2222-4222-8222-222222222222";
  const blobs = (...used: number[]) => [cursorSystemBlob("gpt-6-sol"), cursorReasoningBlob("gpt-6-sol"), ...used.map((tokens) => cursorStateBlob(tokens))];

  test("the carrier has a live run: the launch needs no CODEMUX_TRY_UNPROVEN and prints no notice", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    const meter = openTuiMeter(getAdapter("cursor", { PATH: "", HOME: home() }), input({ model: "gpt-6-sol" }))!;
    expect((await meter.end())[0]).toBe("codemux: Cursor's chat record: 0 model request(s); spent 0 of 1 USD at list prices");
  });

  test("a chat's cost is its requests at list prices, less those charged before", () => {
    const all = cursorChatCost([1_000_000, 2_000_000], 0, ["gpt-6-sol"], "gpt-6-sol", "2026-12-13T00:00:00Z")!;
    const later = cursorChatCost([1_000_000, 2_000_000], 1, ["gpt-6-sol"], "gpt-6-sol", "2026-12-13T00:00:00Z")!;
    expect(all).toBeGreaterThan(later);
    expect(later).toBeGreaterThan(0);
    expect(cursorChatCost([5], 1, ["gpt-6-sol"], "gpt-6-sol", "2026-12-13T00:00:00Z")).toBe(0);
    expect(cursorChatCost([5], 0, ["composer-2.5"], undefined, "2026-12-13T00:00:00Z")).toBeNull();
  });

  test("chats that appear after the launch began are priced; one that existed before is not, and the limit stops the launch", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const own = home();
    const adapter = getAdapter("cursor", { PATH: "", HOME: own }) as CursorAdapter;
    const state = adapter.recordStateRoot();
    writeCursorChat(state, CHAT_A, blobs(9_000_000));
    expect(cursorChatDirectories(state)).toHaveLength(1);
    let stops = 0;
    const monitor = new CursorRecordBudget(state, 1, "gpt-6-sol", () => { stops += 1; });
    writeCursorChat(state, CHAT_A, [cursorStateBlob(18_000_000)], true);
    monitor.poll();
    expect([monitor.stopped, stops]).toEqual([null, 0]);
    writeCursorChat(state, CHAT_B, blobs(9_000_000));
    monitor.poll();
    expect([monitor.stopped, stops]).toEqual(["budget-limit", 1]);
    expect(monitor.end().requests).toBe(1);
    // The launch itself: the model needs a list price, and the reading is printed at the end.
    expect(() => openTuiMeter(adapter, input({ model: "composer-2.5" }))).toThrow("has none");
    const meter = openTuiMeter(adapter, input({ model: "gpt-6-sol", maxBudgetUsd: 500 }))!;
    const lines = await meter.end();
    expect(lines[0]).toBe("codemux: Cursor's chat record: 0 model request(s); spent 0 of 500 USD at list prices");
    expect(lines[1]).toBe("codemux: Cursor's chat recorded no model request for this launch, so the spend limit was not kept");
  });

  // Live on 2026-12-24 (macOS, Cursor 2026.12.23): each reading listed every chat folder of the state root, one reading took 22 s, and the TUI was stopped four requests late.
  test("a TUI launch reads the chat folder of its working directory alone", async () => {
    const own = home(), cwd = join(own, "work");
    mkdirSync(cwd, { recursive: true });
    const adapter = getAdapter("cursor", { PATH: "", HOME: own }) as CursorAdapter;
    const state = adapter.recordStateRoot();
    const folders = cursorProjectFolders(cwd);
    expect(folders).toContain(createHash("md5").update(realpathSync(cwd)).digest("hex"));
    expect(cursorProjectFolders(join(own, "missing"))).toHaveLength(1);
    let stops = 0;
    const monitor = new CursorRecordBudget(state, 1, "gpt-6-sol", () => { stops += 1; }, null, undefined, folders);
    // A chat another cursor-agent process starts in another directory is not this launch's.
    writeCursorChat(state, CHAT_A, blobs(9_000_000));
    monitor.poll();
    expect([monitor.stopped, stops, monitor.end().requests]).toEqual([null, 0, 0]);
    writeCursorChat(state, CHAT_B, blobs(9_000_000), false, folders[0]);
    monitor.poll();
    expect([monitor.stopped, stops, monitor.end().requests]).toEqual(["budget-limit", 1, 1]);
    expect(cursorChatDirectories(state, folders)).toEqual([join(state, "chats", folders[0]!, CHAT_B)]);
    // The launch passes its own directory's folders.
    process.env[TRY_UNPROVEN_ENV] = "1";
    writeCursorChat(state, CHAT_A, blobs(9_000_000), false, "0123456789abcdef0123456789abcdef");
    const meter = openTuiMeter(adapter, input({ model: "gpt-6-sol", maxBudgetUsd: 500, cwd: join(own, "elsewhere") }))!;
    writeCursorChat(state, "33333333-3333-4333-8333-333333333333", blobs(9_000_000));
    expect((await meter.end()).find((line) => line.includes("chat record:"))).toBe("codemux: Cursor's chat record: 0 model request(s); spent 0 of 500 USD at list prices");
  });

  test("a session's chat is priced from the requests it gained after the process began", () => {
    const state = join(home(), ".cursor");
    writeCursorChat(state, CHAT_A, blobs(9_000_000));
    let stops = 0;
    const monitor = new CursorRecordBudget(state, 1, "gpt-6-sol", () => { stops += 1; }, () => CHAT_A);
    monitor.start();
    monitor.poll();
    expect(stops).toBe(0);
    writeCursorChat(state, CHAT_A, [cursorStateBlob(18_000_000)], true);
    monitor.poll();
    expect(stops).toBe(1);
    expect(monitor.end()).toMatchObject({ requests: 1, stopped: "budget-limit" });
  });
});

describe("droid: the context cap on a TUI launch", () => {
  const env = (): NodeJS.ProcessEnv => ({ PATH: "", HOME: home(), CODEMUX_DROID_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_DROID_PROVIDER_API_KEY: "synthetic-key",
    CODEMUX_DROID_PROVIDER_MODEL: "model-1", CODEMUX_DROID_PROVIDER_MAX_CONTEXT_TOKENS: "1000" });

  test("it has no live run yet: no meter opens, so the adapter refuses the cap, until the launch asks to try it", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    expect(openTuiMeter(getAdapter("droid", env()), input({ maxBudgetUsd: undefined }))).toBeNull();
    process.env[TRY_UNPROVEN_ENV] = "1";
    const adapter = getAdapter("droid", env());
    const meter = openTuiMeter(adapter, input({ maxBudgetUsd: undefined }))!;
    open.push(meter);
    expect(adapter.providerOverride()?.baseUrl).toMatch(LOOPBACK);
    expect(adapter.providerOverrideIssue()).toBeNull();
    const lines = await meter.end();
    expect(lines[0]).toContain("tui.provider-override.max-context-tokens on droid has no live proof yet");
    expect(lines[1]).toBe("codemux: provider meter: 0 model request(s); 0 refused above the context cap of 1000");
  });
});

describe("the stop a record monitor uses", () => {
  test("stopGuardedChildren ends the child a guarded wait spawned, and reports no wait when none is in progress", async () => {
    expect(stopGuardedChildren()).toBe(false);
    const waiting = guardedWait(() => Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopGuardedChildren()).toBe(true);
    expect(await waiting).toBe(143);
    expect(stopGuardedChildren()).toBe(false);
  });

  // Live on 2026-12-24 (macOS, Claude Code 2.1.337 under scode): the stop signaled the sandbox's shell
  // alone, which does not pass SIGTERM on, so the TUI ran on until the SIGKILL of the grace period.
  test.skipIf(process.platform === "win32" || !processTableReadable())("the stop reaches a harness beneath a wrapper that does not pass SIGTERM on", async () => {
    const marker = join(root, "harness-got-sigterm"), ready = join(root, "harness-ready");
    const harness = [
      `process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1"); process.exit(0); });`,
      `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "1");`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    // A shell with a TERM trap runs it only after its foreground command ends, as scode's shell does.
    const waiting = guardedWait(() => Bun.spawn(["/bin/sh", "-c", 'trap : TERM; "$0" -e "$1"; exit 0', process.execPath, harness], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }));
    for (const until = Date.now() + 8_000; !existsSync(ready) && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(ready)).toBe(true);
    expect(stopGuardedChildren()).toBe(true);
    expect(await waiting).toBe(143);
    expect(existsSync(marker)).toBe(true);
  }, 15_000);
});
