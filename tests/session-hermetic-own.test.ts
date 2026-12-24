/** A hermetic session on Goose's or OpenHands's own stored settings, with no
 * provider override: every turn carries into the session's private home
 * what a hermetic run carries (src/session/goose-session-own.ts,
 * src/session/openhands-turn.ts), and with a spend limit the endpoint is
 * the session's meter. Fixtures only; no harness is run. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { prepareGooseSessionOwn } from "../src/session/goose-session-own.js";
import { OPENHANDS_HERMETIC_OVERRIDE_REFUSAL, openhandsSessionStoredLlm } from "../src/session/openhands-home.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-session-hermetic-own-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
const dir = (): string => { const path = join(root, `dir-${count++}`); mkdirSync(path, { recursive: true }); return path; };
const LOCAL = "http://127.0.0.1:41000/cmx-0123/v1";

describe("goose: a hermetic session turn carries the provider of Goose's own configuration", () => {
  function operator(secrets?: string): NodeJS.ProcessEnv {
    const home = dir();
    mkdirSync(join(home, ".config", "goose"), { recursive: true });
    writeFileSync(join(home, ".config", "goose", "config.yaml"), "GOOSE_PROVIDER: openai\nOPENAI_HOST: https://gateway.test\nGOOSE_MODEL: model-1\n");
    if (secrets !== undefined) writeFileSync(join(home, ".config", "goose", "secrets.yaml"), secrets);
    return { PATH: "", HOME: home };
  }
  const runLike: RunRequest = { agent: "goose", prompt: "" };

  test("the provider, its model and its endpoint ride the environment; with a meter the endpoint is the meter's", () => {
    const env = { ...operator(), OPENAI_API_KEY: "synthetic-key" };
    const passed: RunRequest = { ...runLike, passthroughEnv: ["OPENAI_API_KEY"] };
    const plain = prepareGooseSessionOwn(passed, dir(), undefined, false, env).gooseOwnProvider!;
    expect(plain.env).toMatchObject({ GOOSE_PROVIDER: "openai", GOOSE_DISABLE_KEYRING: "1", GOOSE_MODEL: "model-1", OPENAI_HOST: "https://gateway.test" });
    const metered = prepareGooseSessionOwn(passed, dir(), LOCAL, false, env).gooseOwnProvider!;
    expect(metered.env).toMatchObject({ GOOSE_PROVIDER: "openai", OPENAI_HOST: "http://127.0.0.1:41000", OPENAI_BASE_PATH: "cmx-0123/v1/chat/completions" });
    expect(JSON.stringify(metered.env)).not.toContain("synthetic-key");
  });

  test("the one key entry is written again before every turn, so a second turn and a resume do not fail on the file and take a changed key", () => {
    const env = operator("OPENAI_API_KEY: first-synthetic-key\nOTHER_KEY: never-carried\n");
    const home = dir();
    prepareGooseSessionOwn(runLike, home, LOCAL, false, env);
    const secrets = join(home, "config", "secrets.yaml");
    expect(load(readFileSync(secrets, "utf8"))).toEqual({ OPENAI_API_KEY: "first-synthetic-key" });
    writeFileSync(join(env.HOME!, ".config", "goose", "secrets.yaml"), "OPENAI_API_KEY: second-synthetic-key\n");
    expect(() => prepareGooseSessionOwn(runLike, home, LOCAL, false, env)).not.toThrow();
    expect(load(readFileSync(secrets, "utf8"))).toEqual({ OPENAI_API_KEY: "second-synthetic-key" });
    expect(readdirSync(join(home, "config"))).toEqual(["secrets.yaml"]);
  });

  test("a preview writes nothing, and a config directory the turn child replaced with a link is refused", () => {
    const env = operator("OPENAI_API_KEY: first-synthetic-key\n");
    const preview = dir();
    expect(prepareGooseSessionOwn(runLike, preview, undefined, true, env).gooseOwnProvider!.env.GOOSE_PROVIDER).toBe("openai");
    expect(existsSync(join(preview, "config"))).toBe(false);
    const home = dir(), elsewhere = dir();
    symlinkSync(elsewhere, join(home, "config"));
    expect(() => prepareGooseSessionOwn(runLike, home, undefined, false, env)).toThrow("which is not a directory of its own");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a key that is neither passed nor in the secrets file is refused: the keyring is not read", () => {
    expect(() => prepareGooseSessionOwn(runLike, dir(), undefined, false, operator())).toThrow("goose --hermetic cannot carry the key OPENAI_API_KEY");
  });
});

describe("openhands: a hermetic session turn carries the stored llm block", () => {
  const stored = { model: "openai/model-1", base_url: "https://gateway.test/v1", api_key: "synthetic-key" };
  function operator(agent?: object): NodeJS.ProcessEnv {
    const home = dir();
    if (agent !== undefined) {
      mkdirSync(join(home, ".openhands"), { recursive: true });
      writeFileSync(join(home, ".openhands", "agent_settings.json"), JSON.stringify(agent));
    }
    return { PATH: "", HOME: home };
  }

  test("the block is read where a hermetic run reads it; an override or an empty store carries none", () => {
    expect(openhandsSessionStoredLlm(operator({ llm: stored, condenser: { llm: { model: "openai/other" } }, mcp_config: { x: 1 } }))).toEqual({ llm: stored });
    expect(openhandsSessionStoredLlm(operator())).toBeNull();
    expect(openhandsSessionStoredLlm({ ...operator({ llm: stored }), CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://override.test/v1", CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-override-key" })).toBeNull();
    expect(OPENHANDS_HERMETIC_OVERRIDE_REFUSAL).toStartWith("openhands --hermetic requires the provider override or stored settings");
  });

  test("every turn plants the block in the session's home, beside the turn's own settings; a turn without one removes the file", () => {
    const home = dir();
    const file = join(home, ".openhands", "agent_settings.json");
    prepareOpenhandsSessionTurn({ home, tools: "default", model: "codemux-placeholder", stored: { llm: stored } });
    const planted = JSON.parse(readFileSync(file, "utf8")) as { llm: Record<string, unknown> };
    expect(planted.llm).toMatchObject({ model: "openai/model-1", base_url: "https://gateway.test/v1", api_key: "synthetic-key" });
    prepareOpenhandsSessionTurn({ home, tools: "default", effort: "low", model: "codemux-placeholder", stored: { llm: stored } });
    expect((JSON.parse(readFileSync(file, "utf8")) as { llm: Record<string, unknown> }).llm).toMatchObject({ model: "openai/model-1", reasoning_effort: "low" });
    prepareOpenhandsSessionTurn({ home, tools: "default", model: "codemux-placeholder", stored: null });
    expect(existsSync(file)).toBe(false);
  });
});
