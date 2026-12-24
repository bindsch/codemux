/** The carriers of a session's `--max-budget-usd` that are not the override
 * route's meter (src/session/session-meter.ts): Claude Code's own flag, and the default-route meter of Codex and OpenCode on their own
 * login, on a session and on a TUI launch. Fixtures only; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { buildClaudeSessionCommand } from "../src/session/claude-session/builders.js";
import { buildOpenCodeTurnCommand } from "../src/session/opencode-command.js";
import { buildEvent } from "../src/session/protocol.js";
import { NATIVE_SESSION_BUDGET, openSessionMeter, type SessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { isUnproven } from "../src/unproven-carriers.js";
import { readSessionSpend, SESSION_ANNOUNCED, writeSessionSpend } from "../src/session/session-spend.js";
import { openTuiMeter, type TuiMeter } from "../src/tui-meter.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-session-carriers-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registryPath = join(root, "state", "live-sessions.json");
const open: Array<SessionMeter | TuiMeter> = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.end();
  SESSION_ANNOUNCED.id = null;
  delete SESSION_ANNOUNCED.costUsd;
});
const input = (extra: Partial<SessionMeterInput> = {}): SessionMeterInput =>
  ({ model: undefined, maxBudgetUsd: undefined, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, ...extra });
const ended = (id: string, cost: number | null) => buildEvent(9, id, "session_ended", null, { reason: "stdin-close", usage: { cost_usd: cost } });

describe("claude: the harness's own flag keeps a session's spend limit", () => {
  test("claude is the native carrier; zai is not, and its meter carrier is proven (tests/session-budget-harness.test.ts)", () => {
    expect([...NATIVE_SESSION_BUDGET]).toEqual(["claude"]);
    expect(isUnproven("session.max-budget-usd", "zai")).toBe(false);
    expect(isUnproven("session.max-budget-usd", "pi")).toBe(true);
  });

  test.each(["claude"] as const)("%s: the session process gets what is left of the limit as --max-budget-usd, and its reported cost is recorded", async (agent) => {
    const adapter = getAdapter(agent, { PATH: "", HOME: join(root, "no-home") });
    const runLike: RunRequest = { agent, prompt: "", maxBudgetUsd: 2 };
    const fresh = openSessionMeter(adapter, input({ maxBudgetUsd: 2, runLike }))!;
    expect(runLike.maxBudgetUsd).toBe(2);
    const argv = buildClaudeSessionCommand({ agent, autonomy: "read-only", pathEnv: "", maxBudgetUsd: runLike.maxBudgetUsd }).argv;
    expect(argv.slice(argv.indexOf("--max-budget-usd"), argv.indexOf("--max-budget-usd") + 2)).toEqual(["--max-budget-usd", "2"]);
    expect(buildClaudeSessionCommand({ agent, autonomy: "read-only", pathEnv: "" }).argv).not.toContain("--max-budget-usd");
    const id = `${agent}-native`;
    SESSION_ANNOUNCED.id = id;
    ended(id, 0.75);
    expect(await fresh.end()).toEqual(["codemux: session spend: 0.75 of 2 USD"]);
    expect(readSessionSpend(registryPath, id)).toEqual({ limit_usd: 2, spent_usd: 0.75, requests: 0 });

    // A resume: the process is handed the remainder, and its cost is added.
    const resumed: RunRequest = { agent, prompt: "", maxBudgetUsd: 2 };
    const second = openSessionMeter(adapter, input({ maxBudgetUsd: 2, resumeId: id, runLike: resumed }))!;
    expect(resumed.maxBudgetUsd).toBe(1.25);
    ended(id, 1.5);
    expect(await second.end()).toEqual(["codemux: session spend: 2.25 of 2 USD"]);
    expect(() => openSessionMeter(adapter, input({ maxBudgetUsd: 2, resumeId: id, runLike: { ...resumed } })))
      .toThrow(`session ${id} has reached its spend limit: 2.25 USD spent of 2 USD`);
  });

  test("a process that ran a turn and reports no cost marks the record as unpriced and says so", async () => {
    const adapter = getAdapter("claude", { PATH: "", HOME: join(root, "no-home") });
    writeSessionSpend(registryPath, "claude-nocost", { limit_usd: 2, spent_usd: 0.5, requests: 0 });
    const meter = openSessionMeter(adapter, input({ maxBudgetUsd: 2, resumeId: "claude-nocost", runLike: { agent: "claude", prompt: "" } }))!;
    // One turn ran: the spend is unknown, the record is marked and the amount is not changed (review 30).
    SESSION_ANNOUNCED.turns = 1;
    ended("claude-nocost", null);
    expect((await meter.end())[0]).toContain("reported no cost");
    SESSION_ANNOUNCED.turns = 0;
    const record = readSessionSpend(registryPath, "claude-nocost")!;
    expect(record.spent_usd).toBe(0.5);
    expect(record.unpriced).toContain("without reporting its cost");
  });
});

describe("opencode: its own login behind the default-route meter", () => {
  function login(name: string): NodeJS.ProcessEnv {
    const dir = join(root, name);
    const file = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
    file(join(dir, ".cache/opencode/models.json"), { alpha: { api: "https://alpha.invalid/v4" } });
    file(join(dir, ".local/share/opencode/auth.json"), { alpha: { type: "api", key: "synthetic" } });
    return { PATH: "", HOME: dir, CODEMUX_OPENCODE_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_OPENCODE_PROVIDER_OUTPUT_USD_PER_MTOK: "2" };
  }

  test("a session spend limit opens the meter, and every turn's command carries the config layer that points the provider at it", async () => {
    const adapter = getAdapter("opencode", login("opencode-session"));
    expect(adapter.defaultRouteConfig("alpha/model-1")).toBeUndefined();
    const meter = openSessionMeter(adapter, input({ maxBudgetUsd: 1, model: "alpha/model-1" }))!;
    open.push(meter);
    const layer = adapter.defaultRouteConfig("alpha/model-1") as { provider: { alpha: { options: { baseURL: string } } } };
    expect(layer.provider.alpha.options.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    const argv = buildOpenCodeTurnCommand({ autonomy: "read-only", model: "alpha/model-1", routeConfig: layer });
    expect(argv.slice(0, 2)).toEqual(["env", `OPENCODE_CONFIG_CONTENT=${JSON.stringify(layer)}`]);
    // A session without a meter adds nothing.
    expect(buildOpenCodeTurnCommand({ autonomy: "read-only", model: "alpha/model-1", routeConfig: undefined })[0]).toBe("opencode");
    await open.splice(0)[0]!.end();
    expect(adapter.defaultRouteConfig("alpha/model-1")).toBeUndefined();
  });

  test("a TUI spend limit opens the meter, and the TUI environment carries the same config layer", async () => {
    const adapter = getAdapter("opencode", login("opencode-tui"));
    expect(adapter.getTuiEnv("alpha/model-1")).toEqual({});
    const meter = openTuiMeter(adapter, { model: "alpha/model-1", maxBudgetUsd: 1, networkRestricted: false, printOnly: false })!;
    open.push(meter);
    const env = adapter.getTuiEnv("alpha/model-1");
    expect(Object.keys(env)).toEqual(["OPENCODE_CONFIG_CONTENT"]);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).provider.alpha.options.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect((await open.splice(0)[0]!.end())[0]).toContain("spent 0 of 1 USD");
    expect(adapter.getTuiEnv("alpha/model-1")).toEqual({});
  });

  test("a login whose provider codemux cannot name is refused, on a session and on a TUI launch", () => {
    const bare = () => getAdapter("opencode", { PATH: "", HOME: join(root, "opencode-bare") });
    expect(() => openSessionMeter(bare(), input({ maxBudgetUsd: 1 }))).toThrow("--max-budget-usd on a session needs a provider override for opencode");
    expect(() => openTuiMeter(bare(), { model: undefined, maxBudgetUsd: 1, networkRestricted: false, printOnly: false })).toThrow("--max-budget-usd on tui needs a provider override for opencode");
  });
});
