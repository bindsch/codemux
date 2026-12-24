/** The provider meter of a `codemux session` (src/session/session-meter.ts):
 * which sessions get one, how identity and delivery are kept apart, how the
 * spend limit is kept across resumes, and which requests are refused. Real
 * adapters over a synthetic environment and a local stand-in provider; no
 * harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_IDS, getAdapter } from "../src/adapters/index.js";
import { METER_BUDGET_AGENTS, METER_CAPS } from "../src/provider-meter/route.js";
import { providerIdentityBaseUrl, readProviderOverride, type ProviderOverride } from "../src/provider-override.js";
import { buildSessionStarted } from "../src/session/protocol.js";
import { openSessionMeter, SESSION_METER_CAPS, sessionWantsMeter, type SessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { readSessionSpend, SESSION_ANNOUNCED, sessionSpendPath, writeSessionSpend } from "../src/session/session-spend.js";
import type { AgentId } from "../src/types.js";
import { SESSION_METER_STREAMS } from "../src/session/meter.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-session-meter-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registryPath = join(root, "state", "live-sessions.json");
const open: SessionMeter[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.end();
  for (const server of servers.splice(0)) await server.stop(true);
  SESSION_ANNOUNCED.id = null;
});

const UPSTREAM = "https://provider.invalid/v1";
function environment(agent: AgentId, extra: Record<string, string> = {}, baseUrl = UPSTREAM): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: join(root, "no-home"), [`${prefix}BASE_URL`]: baseUrl, [`${prefix}API_KEY`]: "synthetic-key", [`${prefix}MODEL`]: "selected-model",
    ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [`${prefix}${name}`, value])) };
}
const PRICE = { INPUT_USD_PER_MTOK: "1000", OUTPUT_USD_PER_MTOK: "2000" };
const input = (extra: Partial<SessionMeterInput> = {}): SessionMeterInput =>
  ({ model: undefined, maxBudgetUsd: undefined, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, ...extra });
function meter(agent: AgentId, env: NodeJS.ProcessEnv, extra: Partial<SessionMeterInput> = {}): { meter: SessionMeter | null; override: ProviderOverride | null; adapter: ReturnType<typeof getAdapter> } {
  const adapter = getAdapter(agent, env);
  const override = adapter.providerOverride();
  const opened = openSessionMeter(adapter, input({ overrides: [override], ...extra }));
  if (opened) open.push(opened);
  return { meter: opened, override, adapter };
}
const OVERRIDE_BUDGET = [...METER_BUDGET_AGENTS].sort();
const variable = (cap: string) => cap === "maxOutputTokens" ? "MAX_OUTPUT_TOKENS" : "MAX_CONTEXT_TOKENS";

describe("the session's provider meter", () => {
  test.each(AGENT_IDS.filter((agent) => agent !== "cursor"))("%s: a session with no spend limit and no meter-kept cap gets no meter and is not a metered launch", (agent) => {
    for (const env of [{ PATH: "", HOME: join(root, "no-home") }, environment(agent)]) {
      const adapter = getAdapter(agent, env);
      expect(sessionWantsMeter(adapter, undefined)).toBe(false);
      // On an override the meter may still open to read usage and deltas (tests/session-meter-streams.test.ts); it limits nothing.
      const opened = openSessionMeter(adapter, input());
      if (opened !== null) open.push(opened);
      expect(opened === null).toBe(SESSION_METER_STREAMS[agent] === undefined || !(`CODEMUX_${agent.toUpperCase()}_PROVIDER_BASE_URL` in env));
      expect(adapter.meteredCommand).toBe(false);
    }
  });

  test.each(OVERRIDE_BUDGET)("%s: a spend limit on the override route opens a meter; the record identity stays the operator's endpoint and the launch gets the meter's address", (agent) => {
    const env = environment(agent, PRICE);
    const { meter: opened, override } = meter(agent, env, { maxBudgetUsd: 2 });
    expect(opened).not.toBeNull();
    // Delivery: the override object the launch code carries now names loopback.
    expect(override!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    // Identity: what the registry and the Codex provider home are named by.
    expect(providerIdentityBaseUrl(override!.baseUrl!)).toBe(UPSTREAM);
    // The route is this launch's alone: the same variables read for another launch name the operator's endpoint.
    expect(readProviderOverride(agent, { ...env })!.baseUrl).toBe(UPSTREAM);
  });

  test.each(OVERRIDE_BUDGET)("%s: the adapter of a session with a spend limit validates as a metered launch", (agent) => {
    const adapter = getAdapter(agent, environment(agent, PRICE));
    expect(sessionWantsMeter(adapter, 1)).toBe(true);
    adapter.forMeteredCommand();
    expect(() => adapter.validateRunRequest({ agent, prompt: "p", cwd: root, maxBudgetUsd: 1 })).not.toThrow();
  });

  // Claude Code keeps the limit with its own flag (tests/session-budget-carriers.test.ts), and Z.AI through the meter
  // (tests/session-budget-harness.test.ts; proven live on 2026-12-24).
  test.each(["pi", "cursor"] as const)("%s: a session spend limit is refused, with the reason and the run alternative", (agent) => {
    const adapter = getAdapter(agent, agent === "cursor" ? { PATH: "", HOME: join(root, "no-home") } : environment(agent, PRICE));
    expect(() => openSessionMeter(adapter, input({ maxBudgetUsd: 1 }))).toThrow(`--max-budget-usd is not supported on a session for ${agent}`);
    expect(() => openSessionMeter(adapter, input({ maxBudgetUsd: 1 }))).toThrow("use run");
  });

  test.each(OVERRIDE_BUDGET.filter((agent) => agent !== "codex" && agent !== "opencode"))("%s: a session spend limit on the harness's own login is refused", (agent) => {
    const adapter = getAdapter(agent, { PATH: "", HOME: join(root, "no-home") });
    expect(() => openSessionMeter(adapter, input({ maxBudgetUsd: 1 }))).toThrow(`--max-budget-usd on a session needs a provider override for ${agent}`);
  });

  test("codex: a session spend limit on the harness's own login opens the default-route meter, and the session launch carries its address", () => {
    const env = { PATH: "", HOME: join(root, "codex-own"), CODEX_HOME: join(root, "codex-own", ".codex") };
    const adapter = getAdapter("codex", env);
    const opened = openSessionMeter(adapter, input({ maxBudgetUsd: 1, model: "gpt-5.5" }));
    expect(opened).not.toBeNull();
    open.push(opened!);
    const flags = adapter.defaultRouteFlags({ agent: "codex", prompt: "", model: "gpt-5.5", maxBudgetUsd: 1 });
    expect(flags.join(" ")).toMatch(/base_url="http:\/\/127\.0\.0\.1:\d+/);
    // Without a meter the same adapter adds nothing to a session's arguments.
    expect(getAdapter("codex", { ...env, HOME: join(root, "codex-plain") }).defaultRouteFlags({ agent: "codex", prompt: "" })).toEqual([]);
  });

  const capCases = Object.entries(METER_CAPS).flatMap(([agent, caps]) => caps!.map((cap) => [agent as AgentId, cap] as const));
  test.each(capCases)("%s: a provider %s cap the harness has no setting for opens the session's meter without a spend limit", (agent, cap) => {
    const env = environment(agent, { [variable(cap)]: "512" });
    const adapter = getAdapter(agent, env);
    expect(sessionWantsMeter(adapter, undefined)).toBe(true);
    adapter.forMeteredCommand();
    expect(adapter.providerOverrideIssue()).toBeNull();
    const override = adapter.providerOverride();
    const opened = openSessionMeter(adapter, input({ overrides: [override] }));
    expect(opened).not.toBeNull();
    open.push(opened!);
    expect(override!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(providerIdentityBaseUrl(override!.baseUrl!)).toBe(UPSTREAM);
  });

  test("every meter cap is one a live session proved (2026-12-23, Linux, provider override on a local endpoint)", () => {
    const list = (table: typeof METER_CAPS) => Object.entries(table).flatMap(([agent, caps]) => caps!.map((cap) => `${agent}:${cap}`)).sort();
    expect(list(SESSION_METER_CAPS)).toEqual(list(METER_CAPS));
  });

  test("a cap no live session has proven would get no meter, so the adapter refuses it; under a spend limit the same text is given", () => {
    const saved = SESSION_METER_CAPS.aider;
    (SESSION_METER_CAPS as Record<string, unknown>).aider = [];
    try {
      const env = environment("aider", { MAX_CONTEXT_TOKENS: "512", ...PRICE });
      expect(sessionWantsMeter(getAdapter("aider", env), undefined)).toBe(false);
      const issue = getAdapter("aider", env).providerOverrideIssue()!;
      expect(issue).toContain("cannot");
      expect(() => sessionWantsMeter(getAdapter("aider", env), 1)).toThrow(issue);
    } finally { (SESSION_METER_CAPS as Record<string, unknown>).aider = saved; }
  });

  test("a session without a route to loopback refuses its meter-kept cap instead of dropping it", () => {
    const adapter = getAdapter("aider", environment("aider", { MAX_CONTEXT_TOKENS: "512" }));
    expect(() => openSessionMeter(adapter, input({ overrides: [adapter.providerOverride()], networkRestricted: true }))).toThrow();
  });
});

describe("the session's spend across turns and resumes", () => {
  /** A stand-in provider that answers every chat completion with fixed token counts. */
  function provider(): string {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({
      id: "c", object: "chat.completion", model: "selected-model", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }) });
    servers.push(server);
    return `http://127.0.0.1:${server.port}/v1`;
  }
  const ask = (baseUrl: string) => fetch(`${baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic-key" },
    body: JSON.stringify({ model: "selected-model", messages: [{ role: "user", content: "hi" }] }) });
  // 100 input at 1000 USD per million and 50 output at 2000: 0.2 USD a request.

  test("a fresh session records its spend under the id it announced, and a resume starts from it", async () => {
    const upstream = provider();
    const env = environment("aider", PRICE, upstream);
    const first = meter("aider", env, { maxBudgetUsd: 1 });
    expect((await ask(first.override!.baseUrl!)).status).toBe(200);
    buildSessionStarted(1, "session-a", null, { agent: "aider", model: null, cwd: root, capabilities: {} as never, resume: false } as never);
    const lines = await open.splice(0)[0]!.end();
    expect(lines[0]).toContain("spent 0.2 of 1 USD");
    expect(readSessionSpend(registryPath, "session-a")).toEqual({ limit_usd: 1, spent_usd: 0.2, requests: 1 });

    // The resume is another process with another meter port; identity is unchanged and the spend carries over.
    const second = meter("aider", environment("aider", PRICE, upstream), { maxBudgetUsd: 1, resumeId: "session-a" });
    expect(providerIdentityBaseUrl(second.override!.baseUrl!)).toBe(upstream);
    expect((await ask(second.override!.baseUrl!)).status).toBe(200);
    expect((await open.splice(0)[0]!.end())[0]).toContain("spent 0.4 of 1 USD");
    expect(readSessionSpend(registryPath, "session-a")).toEqual({ limit_usd: 1, spent_usd: 0.4, requests: 2 });
  });

  test("the response that reaches the limit is delivered, later requests are answered by the meter, and the next resume is refused", async () => {
    const upstream = provider();
    writeSessionSpend(registryPath, "session-b", { limit_usd: 0.5, spent_usd: 0.4, requests: 2 });
    const resumed = meter("aider", environment("aider", PRICE, upstream), { maxBudgetUsd: 0.5, resumeId: "session-b" });
    expect((await ask(resumed.override!.baseUrl!)).status).toBe(200);
    expect((await ask(resumed.override!.baseUrl!)).status).not.toBe(200);
    const lines = await open.splice(0)[0]!.end();
    expect(lines[0]).toContain("of 0.5 USD");
    expect(lines).toContain("codemux: the session reached its spend limit of 0.5 USD; no further model request is sent");
    expect(readSessionSpend(registryPath, "session-b")!.spent_usd).toBeCloseTo(0.6, 6);
    const adapter = getAdapter("aider", environment("aider", PRICE, upstream));
    expect(() => openSessionMeter(adapter, input({ maxBudgetUsd: 0.5, resumeId: "session-b", overrides: [adapter.providerOverride()] })))
      .toThrow("session session-b has reached its spend limit: 0.6 USD spent of 0.5 USD");
    // A higher limit resumes it.
    expect(meter("aider", environment("aider", PRICE, upstream), { maxBudgetUsd: 2, resumeId: "session-b" }).meter).not.toBeNull();
  });

  test("a session with a cap and no spend limit records no spend", async () => {
    const capped = meter("aider", environment("aider", { MAX_CONTEXT_TOKENS: "30000" }, provider()), { resumeId: "session-c" });
    await ask(capped.override!.baseUrl!);
    const lines = await open.splice(0)[0]!.end();
    expect(lines[0]).toContain("0 refused above the context cap of 30000");
    expect(readSessionSpend(registryPath, "session-c")).toBeNull();
  });

  test("the spend file is read strictly: another shape refuses the resume (review 30), and a session id that is not a file name is refused", () => {
    const path = sessionSpendPath(registryPath, "session-d");
    mkdirSync(dirname(path), { recursive: true });
    for (const text of ["not json", "null", "[]", JSON.stringify({ limit_usd: 1, spent_usd: -1 }), JSON.stringify({ limit_usd: "1", spent_usd: 1 })]) {
      writeFileSync(path, text);
      // Read as "no record", a damaged file gave the resume the whole limit again.
      expect(() => readSessionSpend(registryPath, "session-d")).toThrow("spend record cannot be read");
    }
    writeSessionSpend(registryPath, "session-d", { limit_usd: 1, spent_usd: 0.25, requests: 3 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ limit_usd: 1, spent_usd: 0.25, requests: 3 });
    expect(() => sessionSpendPath(registryPath, "../escape")).toThrow("not a file name");
  });
});
