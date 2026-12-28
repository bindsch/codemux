/**
 * Kimi's own-configuration route (src/own-route-kimi.ts): which run has a
 * route the meter can stand in front of, read from the Kimi home the
 * harness process will use, and every reason a configuration has none.
 * tests/kimi-spend.test.ts covers the routed case and the config edit.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseKimiConfig } from "../src/kimi-hermetic.js";
import { kimiConfigRoute, kimiRoute } from "../src/own-route-kimi.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/own-route-kimi-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let homes = 0;
/** A Kimi home with `config` as its config.toml; none when `config` is null. */
const kimiHome = (config: string | null): string => {
  const path = join(root, `kimi-${homes++}`);
  mkdirSync(path, { recursive: true });
  if (config !== null) writeFileSync(join(path, "config.toml"), config);
  return path;
};

const provider = (name: string, fields: string[]): string[] => [`[providers.${name}]`, ...fields, ""];
const model = (name: string, fields: string[]): string[] => [`[models."${name}"]`, ...fields, ""];
const OWN = provider("own", ['type = "openai"', 'base_url = "https://llm.example/v1/"', 'api_key = "placeholder"']);
const CONFIG = ['default_model = "own/a"', "", ...OWN, ...model("own/a", ['provider = "own"', 'model = "a"'])].join("\n");
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "kimi", prompt: "hi", ...extra });

describe("the route of a run, from the Kimi home of its process", () => {
  test("KIMI_CODE_HOME names the home, and the run's model selects the entry", () => {
    const config = [CONFIG, ...provider("second", ['type = "kimi"', 'base_url = "http://127.0.0.1:8011/v1"', 'api_key = "placeholder"']),
      ...model("second/b", ['provider = "second"', 'model = "b"'])].join("\n");
    const home = kimiHome(config);
    expect(kimiRoute(request(), { KIMI_CODE_HOME: home })).toEqual({ upstream: "https://llm.example/v1", providers: ["own"] });
    expect(kimiRoute(request({ model: "second/b" }), { KIMI_CODE_HOME: home })).toEqual({ upstream: "http://127.0.0.1:8011/v1", providers: ["second"] });
    // Without a request (a TUI launch) the default model is the route's.
    expect(kimiRoute(undefined, { KIMI_CODE_HOME: home })).toEqual({ upstream: "https://llm.example/v1", providers: ["own"] });
  });

  test("without KIMI_CODE_HOME the home is .kimi-code under an absolute HOME", () => {
    const home = join(root, "account");
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    writeFileSync(join(home, ".kimi-code", "config.toml"), CONFIG);
    expect(kimiRoute(request(), { HOME: home })).toEqual({ upstream: "https://llm.example/v1", providers: ["own"] });
    // KIMI_CODE_HOME wins over HOME.
    expect(kimiRoute(request(), { HOME: home, KIMI_CODE_HOME: kimiHome(null) })).toBeNull();
  });

  test("a run with no home to read, or no config.toml in it, has no route and no reason", () => {
    expect(kimiRoute(request(), {})).toBeNull();
    expect(kimiRoute(request(), { HOME: "relative/home" })).toBeNull();
    expect(kimiRoute(request(), { KIMI_CODE_HOME: "relative/kimi" })).toBeNull();
    expect(kimiRoute(request(), { KIMI_CODE_HOME: kimiHome(null) })).toBeNull();
  });

  test("a config.toml that cannot be read or parsed is a stated reason, not a missing route", () => {
    const unreadable = { unknown: "Kimi's config.toml cannot be read" };
    expect(kimiRoute(request(), { KIMI_CODE_HOME: kimiHome('default_model = "unterminated') })).toEqual(unreadable);
    // A directory where the file should be.
    const home = kimiHome(null);
    mkdirSync(join(home, "config.toml"));
    expect(kimiRoute(request(), { KIMI_CODE_HOME: home })).toEqual(unreadable);
  });

  test("a run that passes KIMI_MODEL_NAME builds its provider from variables, so config.toml is not read", () => {
    const route = kimiRoute(request(), { KIMI_MODEL_NAME: "k3", KIMI_CODE_HOME: kimiHome('default_model = "unterminated') });
    expect(route).toEqual({ unknown: "the run passes KIMI_MODEL_NAME, so Kimi builds its provider from KIMI_MODEL_* variables and not from config.toml" });
  });

  test("a prompt that runs over Kimi's ACP server has no route", () => {
    const home = kimiHome(CONFIG);
    const over = { unknown: "a prompt of this length runs over Kimi's ACP server, which the meter's route does not carry" };
    expect(kimiRoute(request({ prompt: "x".repeat(40 * 1024) }), { KIMI_CODE_HOME: home })).toEqual(over);
    expect(kimiRoute(request({ promptOffArgv: true }), { KIMI_CODE_HOME: home })).toEqual(over);
  });
});

describe("the reasons a configuration has no route", () => {
  const route = (lines: string[], alias?: string) => kimiConfigRoute(parseKimiConfig(lines.join("\n")), alias);

  test("no model to resolve: no default_model and none given", () => {
    expect(route([...OWN])).toBeNull();
    expect(route(['default_model = ""', "", ...OWN])).toBeNull();
    expect(route(["default_model = 3", "", ...OWN])).toBeNull();
  });

  test("a model on another protocol", () => {
    expect(route([...OWN, ...model("own/a", ['provider = "own"', 'protocol = "anthropic"'])], "own/a"))
      .toEqual({ unknown: "the Kimi model own/a uses the protocol anthropic, and the meter stands in front of chat completions only" });
    // The protocol the meter reads is accepted when it is stated.
    expect(route([...OWN, ...model("own/a", ['provider = "own"', 'protocol = "openai"'])], "own/a")).toEqual({ upstream: "https://llm.example/v1", providers: ["own"] });
  });

  test("a model that names no provider entry", () => {
    const none = { unknown: "the Kimi model own/a names no provider of config.toml" };
    expect(route([...OWN, ...model("own/a", ['provider = "absent"'])], "own/a")).toEqual(none);
    expect(route([...OWN, ...model("own/a", ['model = "a"'])], "own/a")).toEqual(none);
  });

  test("a provider whose base URL comes from its env table", () => {
    const lines = [...provider("own", ['type = "openai"', 'base_url = "https://llm.example/v1"']), "[providers.own.env]", 'OPENAI_BASE_URL = "https://elsewhere.example/v1"', "",
      ...model("own/a", ['provider = "own"'])];
    expect(route(lines, "own/a")).toEqual({ unknown: "the Kimi provider own takes its base URL from its env table, which the entry that points Kimi at the meter does not replace" });
  });

  test("a base_url that is not a plain http(s) URL", () => {
    const none = { unknown: "the Kimi provider own names no plain http(s) base_url" };
    for (const value of ['"not a url"', '"ftp://llm.example/v1"', '"https://user:pw@llm.example/v1"', '"https://llm.example/v1?key=1"', '"https://llm.example/v1#part"',
      '" https://llm.example/v1"', '""', "8011"]) {
      expect(route([...provider("own", ['type = "openai"', `base_url = ${value}`]), ...model("own/a", ['provider = "own"'])], "own/a")).toEqual(none);
    }
    expect(route([...provider("own", ['type = "openai"']), ...model("own/a", ['provider = "own"'])], "own/a")).toEqual(none);
  });

  test("a secondary model on the same endpoint keeps the route; one on a second endpoint has none", () => {
    const second = (url: string) => ['default_model = "own/a"', 'secondary_model = "small/b"', "", ...OWN, ...provider("small", ['type = "kimi"', `base_url = "${url}"`]),
      ...model("own/a", ['provider = "own"']), ...model("small/b", ['provider = "small"'])];
    // Every provider entry on the endpoint is listed, so each is pointed at the meter.
    expect(route(second("https://llm.example/v1"))).toEqual({ upstream: "https://llm.example/v1", providers: ["own", "small"] });
    expect(route(second("https://other.example/v1"))).toEqual({ unknown: "Kimi's secondary model goes to a second endpoint, and one meter stands in front of one endpoint" });
    // A secondary model that is not defined is named.
    expect(route(['default_model = "own/a"', 'secondary_model = "gone"', "", ...OWN, ...model("own/a", ['provider = "own"'])]))
      .toEqual({ unknown: "Kimi's config.toml defines no model named gone" });
  });
});
