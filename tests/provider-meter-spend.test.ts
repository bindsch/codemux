/** The spend limit and the served model that codemux's provider meter
 * carries on a provider-override run for harnesses with neither of their
 * own: aider, cline, copilot, droid, goose, gemini, kimi, openhands and
 * qwen for the limit; aider, cline, droid, kimi, openhands and qwen for
 * the served model. Real adapters over a synthetic environment and an in-process
 * endpoint; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { PARITY } from "../src/parity/index.js";
import { METER_SERVED_AGENTS, openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { DEFAULT_ROUTE_AGENTS, METER_BUDGET_AGENTS, OWN_CONFIG_ROUTE_AGENTS } from "../src/provider-meter/route.js";
import { readProviderOverride } from "../src/provider-override.js";
import { SERVED_MODEL_EVIDENCE_HARNESSES } from "../src/result-envelope/index.js";
import type { AgentId, RunRequest, RunResult } from "../src/types.js";
import { RECORD_BUDGET_AGENTS } from "./helpers/parity-meter.js";

const OVERRIDE_BUDGET: AgentId[] = ["agy", "aider", "cline", "copilot", "droid", "goose", "gemini", "kimi", "openhands", "qwen"];
const OVERRIDE_SERVED: AgentId[] = ["aider", "cline", "droid", "kimi", "openhands", "qwen"];

// A working directory with no project configuration, which some adapters refuse.
const cwd = mkdtempSync(join(tmpdir(), "codemux-meter-spend-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const open: RunMeter[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.close();
  for (const server of servers.splice(0)) await server.stop(true);
});

/** An endpoint that answers every chat completion as `served-model` with 1200 prompt and 3 completion tokens. */
function endpoint(): { base: string; requests: () => number } {
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    requests += 1;
    return Response.json({ id: "c1", object: "chat.completion", model: "served-model",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1200, completion_tokens: 3, total_tokens: 1203 } });
  } });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}/v1`, requests: () => requests };
}

function environment(agent: AgentId, base: string, price: boolean): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: "/nonexistent-home", [`${prefix}BASE_URL`]: base, [`${prefix}API_KEY`]: "synthetic-key", [`${prefix}MODEL`]: "asked-model",
    ...(price ? { [`${prefix}INPUT_USD_PER_MTOK`]: "100", [`${prefix}OUTPUT_USD_PER_MTOK`]: "100" } : {}) };
}

const chat = (base: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "asked-model", messages: [{ role: "user", content: "hi" }] }) });
const answered = (agent: AgentId): RunResult =>
  ({ stdout: `${JSON.stringify({ reply: "OK", codemux: { agent, served_model: null, failure_code: null } })}\n`, stderr: "", exitCode: 0, success: true });

describe("spend limit kept by the meter on the override route", () => {
  test("the set is the default-route harnesses plus the override-route ones, and each declares the cell with its route", () => {
    expect([...METER_BUDGET_AGENTS].sort()).toEqual([...DEFAULT_ROUTE_AGENTS, ...OVERRIDE_BUDGET].sort());
    for (const agent of OVERRIDE_BUDGET) {
      const state = PARITY[agent]["run.max-budget-usd"];
      expect(state.state, agent).toBe("supported");
      // agy also keeps the limit on its own login, from its own request record: its note names both routes and both live runs.
      // Kimi keeps the limit on its own login from its session record (tests/kimi-spend.test.ts).
      if (state.state === "supported") expect(state.note, agent).toMatch(agent === "kimi" ? /^Override route and own login\. .*Live on 2026-12-24, Linux, through codemux, Kimi Code 2\.10\.0, OAuth login.*Live on 2026-12-11, macOS, through codemux/ : RECORD_BUDGET_AGENTS.has(agent)
        ? /^Run and check, on both routes; a session and a TUI launch on the override route .*Live on 2026-12-11, Linux, through codemux.*Live on 2026-12-12, Linux, own login, through codemux/
        // Aider, Goose and OpenHands also keep the limit on their own configuration (src/own-route.ts): both routes, both live runs.
        : OWN_CONFIG_ROUTE_AGENTS.has(agent) ? /^Override route and own configuration\. .*Live on 2026-12-11, override .*Live on (?:2026-12-23 and )?2026-12-24, Linux, through codemux/
        : /^Override route only\. .*Live on 2026-12-11, (?:Linux|macOS), through codemux/);
      expect(getAdapter(agent, { PATH: "" }).capabilities().budgetLimit, agent).toBe(true);
    }
    // No meter: cursor has no override. Its cell is kept from its own chat record (tests/cursor-spend.test.ts).
    for (const agent of ["cursor"] as const) {
      expect(METER_BUDGET_AGENTS.has(agent), agent).toBe(false);
      const state = PARITY[agent]["run.max-budget-usd"];
      expect(state.state, agent).toBe("supported");
      if (state.state === "supported") expect(state.note, agent).toMatch(/^Run and check; a session and the TUI refuse the flag\./);
    }
  });

  test.each(OVERRIDE_BUDGET)("%s: refused without a meter; on an override run the first charge past the limit stops the run", async (agent) => {
    const fake = endpoint();
    const env = environment(agent, fake.base, true);
    const request: RunRequest = { agent, prompt: "synthetic", autonomy: "high", resultJson: true, maxBudgetUsd: 0.05, cwd };
    const refusal = `${agent} has no spend limit flag; --max-budget-usd is unsupported`;
    // The harness's own route, a session's or the TUI's adapter: no meter, so the limit is refused.
    // agy's run on its own login keeps the limit from its request record (tests/agy-spend-monitor.test.ts); off a run it is refused too.
    const ownLogin = (): void => getAdapter(agent, { PATH: "" }).forMeteredCommand().validateRunRequest(request);
    if (RECORD_BUDGET_AGENTS.has(agent)) expect(ownLogin).not.toThrow(); else expect(ownLogin).toThrow(refusal);
    expect(() => getAdapter(agent, { PATH: "" }).validateRunRequest(request)).toThrow(refusal);
    expect(() => getAdapter(agent, env).validateRunRequest(request)).toThrow(refusal);
    expect(() => getAdapter(agent, env).forMeteredCommand().validateRunRequest(request)).not.toThrow();
    const meter = openRunMeter(getAdapter(agent, env), request, { networkRestricted: false, printOnly: false });
    expect(meter).not.toBeNull();
    open.push(meter!);
    const local = readProviderOverride(agent, env)!.baseUrl!;
    expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
    // 1203 tokens at 100 USD per million: 0.1203 USD, past the limit of 0.05.
    expect((await chat(local)).status).toBe(200);
    const second = await chat(local);
    expect(second.status).not.toBe(200);
    expect(fake.requests()).toBe(1);
    const result = await meter!.finish(answered(agent), request);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("the run reached its spend limit of 0.05 USD");
    const block = JSON.parse(result.stdout).codemux;
    expect(block.failure_code).toBe("budget-limit");
    expect(block.budget).toMatchObject({ limit_usd: 0.05, cost_source: "provider-meter", requests: 1 });
    expect(block.budget.spent_usd).toBeCloseTo(0.1203, 6);
  });

  test("a run within the limit succeeds and reports its spend; a limit without a price is refused at launch", async () => {
    const fake = endpoint();
    const request: RunRequest = { agent: "qwen", prompt: "synthetic", autonomy: "high", resultJson: true, maxBudgetUsd: 5 };
    const env = environment("qwen", fake.base, true);
    const meter = openRunMeter(getAdapter("qwen", env), request, { networkRestricted: false, printOnly: false })!;
    open.push(meter);
    expect((await chat(readProviderOverride("qwen", env)!.baseUrl!)).status).toBe(200);
    const result = await meter.finish(answered("qwen"), request);
    expect(result.success).toBe(true);
    expect(JSON.parse(result.stdout).codemux.budget).toMatchObject({ limit_usd: 5, requests: 1 });
    expect(() => openRunMeter(getAdapter("droid", environment("droid", fake.base, false)), { ...request, agent: "droid" }, { networkRestricted: false, printOnly: false }))
      .toThrow("--max-budget-usd on a droid provider override needs a price");
  });
});

describe("served model read by the meter on the override route", () => {
  test("each harness is in both tables and declares the cell with its route", () => {
    for (const agent of OVERRIDE_SERVED) {
      expect(METER_SERVED_AGENTS.has(agent), agent).toBe(true);
      expect(SERVED_MODEL_EVIDENCE_HARNESSES.has(agent), agent).toBe(true);
      const state = PARITY[agent]["run.served-model-evidence"];
      expect(state.state, agent).toBe("supported");
      // Aider and OpenHands get the meter on their own configuration too (src/own-route.ts): their note names both routes and both live runs.
      if (state.state === "supported") expect(state.note, agent).toMatch(OWN_CONFIG_ROUTE_AGENTS.has(agent)
        ? /^Override route and own configuration\. .*Live on 2026-12-11, override .*Live on (?:2026-12-23 and )?2026-12-24, Linux, through codemux/
        // Kimi's own login names the model from its session record (tests/kimi-spend.test.ts).
        : agent === "kimi" ? /^Override route and own login\. .*Live on 2026-12-24, Linux, through codemux, Kimi Code 2\.10\.0, OAuth login.*Live on 2026-12-11, macOS, through codemux/
        : /^Override route only\. .*served_model stays null\. Live on 2026-12-11/);
    }
  });

  test.each(OVERRIDE_SERVED)("%s: an override run reports the model the endpoint served; without an override there is no meter", async (agent) => {
    const fake = endpoint();
    const env = environment(agent, fake.base, false);
    const request: RunRequest = { agent, prompt: "synthetic", autonomy: "high", resultJson: true };
    expect(openRunMeter(getAdapter(agent, { PATH: "", HOME: "/nonexistent-home" }), request, { networkRestricted: false, printOnly: false })).toBeNull();
    const meter = openRunMeter(getAdapter(agent, env), request, { networkRestricted: false, printOnly: false });
    expect(meter).not.toBeNull();
    open.push(meter!);
    expect((await chat(readProviderOverride(agent, env)!.baseUrl!)).status).toBe(200);
    const result = await meter!.finish(answered(agent), request);
    expect(result.success).toBe(true);
    expect(result.servedModel).toBe("served-model");
    expect(JSON.parse(result.stdout).codemux.served_model).toBe("served-model");
  });
});
