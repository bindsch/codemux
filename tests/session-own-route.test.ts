/** A session's and a TUI launch's `--max-budget-usd` on the harness's own
 * login, where its own configuration names the endpoint (src/own-route.ts):
 * the meter opens in front of that endpoint and the launch delivers the
 * meter's address the way a run does. One test per cell and harness.
 * Fixtures only; no harness is run, and litellm is a stand-in. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { setLitellmResolverForTests } from "../src/own-route-litellm.js";
import { prepareAiderSessionModelSettings } from "../src/session/aider-model-settings.js";
import { aiderSessionHistoryPath, createAiderSessionHistory } from "../src/session/aider-session.js";
import { openSessionMeter, sessionWantsMeter, type SessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { openTuiMeter, type TuiMeter } from "../src/tui-meter.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-session-own-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registryPath = join(root, "state", "live-sessions.json");
const open: Array<SessionMeter | TuiMeter> = [];
/** The stand-in for the harness's litellm: a model goes to its `api_base`, an `openai/` model to ENDPOINT, a `bedrock/` model to a signed provider. */
beforeEach(() => {
  setLitellmResolverForTests((query) => {
    const models = query.models ?? (query.aider?.model === undefined ? [] : [{ model: query.aider.model, api_base: query.environment.OPENAI_API_BASE ?? null }]);
    return { entries: models.map(({ model, api_base }) => {
      const provider = model.split("/")[0]!;
      return { model, provider, upstream: api_base ?? (provider === "bedrock" ? "https://bedrock-runtime.us-west-2.amazonaws.com" : ENDPOINT), path: "/chat/completions" };
    }) };
  });
});
afterEach(async () => { for (const meter of open.splice(0)) await meter.end(); setLitellmResolverForTests(null); });

const ENDPOINT = "http://127.0.0.1:9/v1";
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;
type Own = "aider" | "goose" | "openhands";
let homes = 0;

/** A home whose configuration names ENDPOINT for this harness, and the request that selects it. */
function fixture(agent: Own, provider = "openai"): { env: NodeJS.ProcessEnv; runLike: RunRequest } {
  const home = join(root, `home-${homes++}`);
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = { PATH: "", HOME: home };
  if (agent === "aider") {
    env.OPENAI_API_BASE = ENDPOINT;
    return { env, runLike: { agent, prompt: "", model: `${provider}/model-1`, ...(provider === "openai" ? { passthroughEnv: ["OPENAI_API_BASE"] } : {}) } };
  }
  if (agent === "goose") {
    mkdirSync(join(home, ".config", "goose"), { recursive: true });
    writeFileSync(join(home, ".config", "goose", "config.yaml"), `GOOSE_PROVIDER: ${provider}\nOPENAI_HOST: http://127.0.0.1:9\n`);
    return { env, runLike: { agent, prompt: "" } };
  }
  mkdirSync(join(home, ".openhands"), { recursive: true });
  writeFileSync(join(home, ".openhands", "agent_settings.json"),
    JSON.stringify({ llm: provider === "openai" ? { model: "openai/model-1", base_url: ENDPOINT } : { model: `${provider}/model-1` } }));
  return { env, runLike: { agent, prompt: "" } };
}
const session = (runLike: RunRequest, extra: Partial<SessionMeterInput> = {}): SessionMeterInput =>
  ({ model: runLike.model, maxBudgetUsd: 1, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, runLike, ...extra });
const tui = (runLike: RunRequest) => ({ model: runLike.model, maxBudgetUsd: 1, networkRestricted: false, printOnly: false, passthroughEnv: runLike.passthroughEnv ?? [] });

/** What the launch's environment carries for the meter: Goose's host and path, OpenHands's base URL. Aider's is a settings file. */
function delivered(agent: Own, adapter: ReturnType<typeof getAdapter>, runLike: RunRequest): void {
  const local = adapter.ownRouteLocal()!;
  expect(local).toMatch(LOOPBACK);
  const child = adapter.buildExecutionEnv({}, runLike.passthroughEnv ?? []);
  if (agent === "goose") {
    expect(child.OPENAI_HOST).toBe(new URL(local).origin);
    expect(adapter.ownRouteEnv()).toHaveProperty("OPENAI_BASE_PATH");
  }
  if (agent === "openhands") {
    expect(child.LLM_BASE_URL).toBe(local);
    expect(adapter.ownRouteEnv()).toEqual({ LLM_BASE_URL: local });
  }
  if (agent === "aider") expect(adapter.ownRouteEnv()).toEqual({});
}

describe("session.max-budget-usd on the harness's own configuration", () => {
  test.each(["aider", "goose", "openhands"] as const)("%s: the meter opens in front of the configured endpoint, and every turn is pointed at it", async (agent) => {
    const { env, runLike } = fixture(agent);
    const adapter = getAdapter(agent, env);
    expect(adapter.ownRouteLocal()).toBeUndefined();
    expect(adapter.ownRouteEnv()).toEqual({});
    expect(sessionWantsMeter(adapter, 1, runLike)).toBe(true);
    const meter = openSessionMeter(adapter, session(runLike))!;
    open.push(meter);
    delivered(agent, adapter, runLike);
    if (agent === "aider") {
      // Every turn's model settings file carries the meter's address (aider-driver.ts passes adapter.ownRouteLocal()).
      const historyPath = aiderSessionHistoryPath(mkdtempSync(join(import.meta.dir, "../scratch/fix/aider-own-route-")), crypto.randomUUID());
      createAiderSessionHistory(historyPath);
      const path = prepareAiderSessionModelSettings(historyPath, undefined, adapter.ownRouteLocal())!;
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([{ name: "aider/extra_params", extra_params: { api_base: adapter.ownRouteLocal() } }]);
      expect(JSON.parse(readFileSync(prepareAiderSessionModelSettings(historyPath, 64, adapter.ownRouteLocal())!, "utf8"))[0].extra_params).toEqual({ max_tokens: 64, api_base: adapter.ownRouteLocal() });
    }
    expect((await meter.end())[0]).toBe("codemux: provider meter: 0 model request(s); spent 0 of 1 USD");
    expect(adapter.ownRouteLocal()).toBeUndefined();
  });

  test.each(["aider", "goose", "openhands"] as const)("%s: a configuration whose provider the meter cannot stand in front of is refused with its reason", (agent) => {
    const { env, runLike } = fixture(agent, "bedrock");
    const adapter = getAdapter(agent, env);
    const reason = `${agent} keeps --max-budget-usd through codemux's provider meter, and this session has none: `;
    expect(() => sessionWantsMeter(adapter, 1, runLike)).toThrow(reason);
    expect(() => openSessionMeter(adapter, session(runLike))).toThrow(reason);
  });

  test.each(["goose", "openhands"] as const)("%s: no configuration has no route and names the override", (agent) => {
    const bare = getAdapter(agent, { PATH: "", HOME: join(root, "no-home") });
    expect(() => openSessionMeter(bare, session({ agent, prompt: "" }))).toThrow(`--max-budget-usd on a session needs a provider override for ${agent}`);
  });

  // A hermetic session carries its provider from the same stored settings as a hermetic run
  // (tests/session-hermetic-own.test.ts), so its route is the run's.
  test.each(["goose", "openhands"] as const)("%s: a hermetic session on stored settings has the route of a hermetic run, and its meter opens", async (agent) => {
    const { env, runLike } = fixture(agent);
    const hermetic: RunRequest = { ...runLike, hermetic: true };
    const adapter = getAdapter(agent, env);
    expect(adapter.defaultRouteUpstream(hermetic)).toBe(ENDPOINT);
    expect(sessionWantsMeter(adapter, 1, hermetic)).toBe(true);
    const meter = openSessionMeter(adapter, session(hermetic))!;
    open.push(meter);
    delivered(agent, adapter, hermetic);
    expect((await meter.end())[0]).toBe("codemux: provider meter: 0 model request(s); spent 0 of 1 USD");
  });
});

describe("tui.max-budget-usd on the harness's own configuration", () => {
  test.each(["aider", "goose", "openhands"] as const)("%s: the meter opens, and the launch is pointed at it", async (agent) => {
    const { env, runLike } = fixture(agent);
    const adapter = getAdapter(agent, env);
    const meter = openTuiMeter(adapter, tui(runLike))!;
    open.push(meter);
    delivered(agent, adapter, runLike);
    if (agent === "openhands") expect(adapter.buildTuiCommand()).toContain("--override-with-envs");
    const [flag, path] = adapter.tuiExtraArgs;
    if (agent === "aider") {
      // Aider's TUI reads the meter's address from a model settings file of the launch, removed when it ends.
      expect(flag).toBe("--model-settings-file");
      expect(JSON.parse(readFileSync(path!, "utf8"))).toEqual([{ name: "aider/extra_params", extra_params: { api_base: adapter.ownRouteLocal() } }]);
    } else expect(adapter.tuiExtraArgs).toEqual([]);
    expect((await meter.end())[0]).toBe("codemux: provider meter: 0 model request(s); spent 0 of 1 USD");
    if (agent === "openhands") expect(adapter.buildTuiCommand()).not.toContain("--override-with-envs");
    if (agent === "aider") expect([adapter.tuiExtraArgs, existsSync(path!)]).toEqual([[], false]);
  });

  test.each(["aider", "goose", "openhands"] as const)("%s: a configuration whose provider the meter cannot stand in front of is refused with its reason", (agent) => {
    const { env, runLike } = fixture(agent, "bedrock");
    expect(() => openTuiMeter(getAdapter(agent, env), tui(runLike)))
      .toThrow(`${agent} keeps --max-budget-usd through codemux's provider meter, and this TUI launch has none: `);
  });

  test("an override-route TUI meter delivers nothing through the own-configuration variables", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "", HOME: join(root, "no-home"), CODEMUX_GOOSE_PROVIDER_BASE_URL: ENDPOINT, CODEMUX_GOOSE_PROVIDER_API_KEY: "synthetic-key", CODEMUX_GOOSE_PROVIDER_MODEL: "model-1",
      CODEMUX_GOOSE_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_GOOSE_PROVIDER_OUTPUT_USD_PER_MTOK: "1" };
    const adapter = getAdapter("goose", env);
    open.push(openTuiMeter(adapter, { model: undefined, maxBudgetUsd: 1, networkRestricted: false, printOnly: false })!);
    expect(adapter.ownRouteLocal()).toBeUndefined();
    expect(adapter.ownRouteEnv()).toEqual({});
  });
});
