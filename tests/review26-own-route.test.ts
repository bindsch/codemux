/** Review round 26, own-route findings: the endpoint a meter forwards to
 * is read from the configuration the harness process itself reads
 * (src/own-route.ts, src/own-route-goose.ts, resources/own-route-litellm.py).
 * No harness, no model and no network request is started. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { gooseConfigDir, gooseDeliveryEnv, gooseRoute, prepareGooseOwn } from "../src/own-route-goose.js";
import { litellmCacheKey } from "../src/own-route-litellm-cache.js";
import { setLitellmResolverForTests, type LitellmAnswer, type LitellmQuery } from "../src/own-route-litellm.js";
import { ownRoute } from "../src/own-route.js";
import type { AgentId, RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review26-own-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
function tree(files: Record<string, string> = {}): string {
  const dir = join(root, `dir-${count++}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const request = (agent: AgentId, extra: Partial<RunRequest> = {}): RunRequest => ({ agent, prompt: "hi", ...extra });
let asked: LitellmQuery[] = [];
beforeEach(() => {
  asked = [];
  // Every model goes to the endpoint its `api_base` names.
  setLitellmResolverForTests((query) => {
    asked.push(query);
    return { entries: (query.models ?? []).map(({ model, api_base }) => ({ model, provider: "openai", upstream: api_base ?? "https://api.openai.com/v1", path: "/chat/completions" })) };
  });
});
afterEach(() => setLitellmResolverForTests(null));

// Finding 3: an exported OPENHANDS_PERSISTENCE_DIR that the run does not pass never reaches OpenHands.
test("openhands: the route reads the persistence directory the OpenHands process reads", () => {
  const settings = (base: string) => JSON.stringify({ llm: { model: "openai/m", base_url: base } });
  const home = tree({ ".openhands/agent_settings.json": settings("https://home.test/v1") });
  const moved = tree({ "agent_settings.json": settings("https://moved.test/v1") });
  const environment = { HOME: home, PATH: "", OPENHANDS_PERSISTENCE_DIR: moved };
  // Not passed: the child gets no such variable (src/environment.ts) and reads ~/.openhands.
  const command = getAdapter("openhands", environment).buildRunCommand(request("openhands"));
  expect(command.some((word) => word.startsWith("OPENHANDS_PERSISTENCE_DIR="))).toBe(false);
  expect(getAdapter("openhands", environment).buildExecutionEnv({}, []).OPENHANDS_PERSISTENCE_DIR).toBeUndefined();
  expect(ownRoute("openhands", request("openhands"), environment)).toEqual({ upstream: "https://home.test/v1" });
  // Passed: the child reads the moved directory, and so does the route.
  expect(ownRoute("openhands", request("openhands", { passthroughEnv: ["OPENHANDS_PERSISTENCE_DIR"] }), environment)).toEqual({ upstream: "https://moved.test/v1" });
  // A run with settings of its own gets a copy the adapter makes from the operator's directory, pinned on its command.
  const pinned = getAdapter("openhands", environment).buildRunCommand(request("openhands", { effort: "high" }));
  expect(pinned.find((word) => word.startsWith("OPENHANDS_PERSISTENCE_DIR="))).toStartWith(`OPENHANDS_PERSISTENCE_DIR=${moved}/`);
  expect(ownRoute("openhands", request("openhands", { effort: "high" }), environment)).toEqual({ upstream: "https://moved.test/v1" });
  expect(ownRoute("openhands", request("openhands", { hermetic: true }), environment)).toEqual({ upstream: "https://moved.test/v1" });
  // A relative directory resolves against the child's working directory: no route is claimed.
  expect(ownRoute("openhands", request("openhands", { passthroughEnv: ["OPENHANDS_PERSISTENCE_DIR"] }), { ...environment, OPENHANDS_PERSISTENCE_DIR: "relative" }))
    .toEqual({ unknown: "OPENHANDS_PERSISTENCE_DIR is not an absolute path" });
  // The base URL of a run that names a model comes from the child's environment too.
  expect(ownRoute("openhands", request("openhands", { model: "openai/gpt" }), { HOME: tree(), PATH: "", LLM_BASE_URL: "https://env.test/v1" })).toEqual({ upstream: "https://env.test/v1" });
});

// Finding 5: a passed GOOSE_PATH_ROOT moves Goose's config directory to <root>/config.
test("goose: the route, the delivery and a declared provider's definition follow a passed GOOSE_PATH_ROOT", () => {
  const home = tree({ ".config/goose/config.yaml": "GOOSE_PROVIDER: anthropic\nANTHROPIC_HOST: https://home.test\n" });
  const definition = { name: "mine", engine: "openai", api_key_env: "MINE_API_KEY", base_url: "https://moved.test/v1", models: [], requires_auth: true };
  const moved = tree({ "config/config.yaml": "GOOSE_PROVIDER: mine\n", "config/custom_providers/mine.json": JSON.stringify(definition) });
  const environment = { HOME: home, PATH: "", GOOSE_PATH_ROOT: moved };
  const passed = request("goose", { passthroughEnv: ["GOOSE_PATH_ROOT"] });
  expect(gooseConfigDir({ HOME: home, GOOSE_PATH_ROOT: moved })).toBe(join(moved, "config"));
  expect(gooseConfigDir({ HOME: home, XDG_CONFIG_HOME: "/x" })).toBe("/x/goose");
  // Not passed: the Goose process never sees the variable and reads ~/.config/goose.
  expect(gooseRoute(request("goose"), environment)).toEqual({ upstream: "https://home.test" });
  expect(gooseDeliveryEnv("http://127.0.0.1:1/cmx", environment)).toEqual({ ANTHROPIC_HOST: "http://127.0.0.1:1/cmx" });
  expect(ownRoute("goose", request("goose"), environment)).toEqual({ upstream: "https://home.test" });
  // Passed: the configuration under the root decides.
  expect(gooseRoute(passed, environment)).toEqual({ upstream: "https://moved.test/v1" });
  expect(ownRoute("goose", passed, environment)).toEqual({ upstream: "https://moved.test/v1" });
  expect(gooseDeliveryEnv("http://127.0.0.1:1/cmx", environment, ["GOOSE_PATH_ROOT"])).toEqual({});
  const own = prepareGooseOwn(passed, environment, { local: "http://127.0.0.1:1/cmx/v1" })!;
  // The run's definition is written where the Goose process reads definitions.
  expect(readdirSync(join(moved, "config", "custom_providers")).sort()).toEqual([`${own.env.GOOSE_PROVIDER}.json`, "mine.json"]);
  expect(existsSync(join(home, ".config", "goose", "custom_providers"))).toBe(false);
  own.finalize();
  expect(gooseRoute(passed, { ...environment, GOOSE_PATH_ROOT: "relative" })).toEqual({ unknown: "GOOSE_PATH_ROOT is not an absolute path" });
});

const RUNNER = join(import.meta.dir, "fixtures/own-route-litellm/run.py");
/** The helper against the stand-in `aider`, `litellm` and `httpx` packages (tests/fixtures/own-route-litellm). */
function aiderHelper(home: string, cwd: string, aider: Record<string, unknown>, env: Record<string, string> = {}): LitellmAnswer {
  const config = join(tree({ "empty.yml": "" }), "empty.yml");
  const child = spawnSync("python3", [RUNNER], { input: JSON.stringify({ aider: { settings_file: join(home, "settings.yml"), config_file: config, isolated: false, ...aider } }),
    encoding: "utf8", cwd, env: { PYTHONDONTWRITEBYTECODE: "1", PATH: process.env.PATH ?? "", HOME: home, ...env } });
  expect(child.status, child.stderr).toBe(0);
  const line = child.stdout.split("\n").find((text) => text.startsWith("{\"codemux_own_route\""))!;
  return (JSON.parse(line) as { codemux_own_route: LitellmAnswer }).codemux_own_route;
}
const endpoints = (answer: LitellmAnswer) => answer.entries.map((entry) => [entry.model, entry.upstream]);

// Finding 6: Aider's configuration file and AIDER_* variables name the model and the API base of a plain run.
test("aider: the helper resolves the model and API base of .aider.conf.yml, AIDER_* variables and .env files", () => {
  const KEY = { ANTHROPIC_API_KEY: "placeholder-not-a-key" };
  // Without any configuration the key alone picks the default model.
  expect(endpoints(aiderHelper(tree(), tree(), {}, KEY))).toEqual([["anthropic/claude-sonnet-4-5", "https://api.anthropic.com"]]);
  // The home configuration file names a gateway model: the requests go to the gateway, not to the key's provider.
  const home = tree({ ".aider.conf.yml": "model: openai/x\nopenai-api-base: https://gw.test/v1\nweak-model: openai/small\n" });
  expect(endpoints(aiderHelper(home, tree(), {}, KEY))).toEqual([["openai/x", "https://gw.test/v1"], ["openai/small", "https://gw.test/v1"]]);
  // The run's --model outranks the file's model; the file's API base still applies.
  expect(endpoints(aiderHelper(home, tree(), { model: "openai/named" }, KEY))[0]).toEqual(["openai/named", "https://gw.test/v1"]);
  // The file in the working directory outranks the home file, and a deprecated model switch counts.
  expect(endpoints(aiderHelper(home, tree({ ".aider.conf.yml": "openai-api-base: https://project.test/v1\n" }), {}, KEY))[0]).toEqual(["openai/x", "https://project.test/v1"]);
  expect(endpoints(aiderHelper(tree({ ".aider.conf.yml": "sonnet: true\n" }), tree(), {}))).toEqual([["anthropic/claude-3-7-sonnet-20250219", "https://api.anthropic.com"]]);
  // AIDER_* variables: from the environment, from a .env file, and through --set-env.
  expect(endpoints(aiderHelper(tree(), tree(), {}, { ...KEY, AIDER_MODEL: "openai/e", AIDER_OPENAI_API_BASE: "https://env.test/v1" }))).toEqual([["openai/e", "https://env.test/v1"]]);
  expect(endpoints(aiderHelper(tree({ ".env": "AIDER_MODEL=openai/d\nAIDER_OPENAI_API_BASE=https://dotenv.test/v1\n" }), tree(), {}, KEY))).toEqual([["openai/d", "https://dotenv.test/v1"]]);
  expect(endpoints(aiderHelper(tree({ ".aider.conf.yml": "model: openai/s\nset-env: OPENAI_API_BASE=https://setenv.test/v1\nalias: short:openai/long\n" }), tree(), { model: "short" })))
    .toEqual([["openai/long", "https://setenv.test/v1"]]);
  // A run that loads none of Aider's own files (--hermetic) reads none of them here.
  expect(endpoints(aiderHelper(home, tree(), { isolated: true }, KEY))).toEqual([["anthropic/claude-sonnet-4-5", "https://api.anthropic.com"]]);
});

test("aider: the question names the run's --config file, and a changed .aider.conf.yml asks again", () => {
  const home = tree(), cwd = tree();
  setLitellmResolverForTests((query) => { asked.push(query); return { entries: [] }; });
  ownRoute("aider", request("aider", { cwd }), { HOME: home, PATH: "" });
  expect(asked[0]!.aider!.config_file).toEndWith("resources/aider-empty.yml");
  expect(existsSync(asked[0]!.aider!.config_file!)).toBe(true);
  // The disk cache's key covers the files that now decide the answer.
  const prefix = tree({ "lib/python3/site-packages/litellm-1.81.10.dist-info/METADATA": "" });
  const key = () => litellmCacheKey({ script: "aider", cwd, environment: { HOME: home }, aider: { settings_file: "/s.yml", isolated: false } }, join(prefix, "bin", "python3"));
  const before = key();
  expect(before).not.toBeNull();
  expect(key()).toBe(before);
  writeFileSync(join(home, ".aider.conf.yml"), "model: openai/x\n");
  const withHome = key();
  expect(withHome).not.toBe(before);
  writeFileSync(join(cwd, ".aider.conf.yml"), "model: openai/y\n");
  expect(key()).not.toBe(withHome);
});
