/** The helper that asks a harness's own litellm for a model's endpoint
 * (resources/own-route-litellm.py, src/own-route-litellm.ts). The helper
 * runs here against stand-in `litellm` and `httpx` modules that build the
 * URLs the real library builds (tests/fixtures/own-route-litellm); the
 * launcher runs against a stand-in console script. No harness, no model
 * and no network request is started. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LITELLM_HELPER_PATH, resolveLitellm, runLitellmHelper, setLitellmResolverForTests, type LitellmAnswer } from "../src/own-route-litellm.js";
import { litellmRoute } from "../src/own-route.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-own-route-litellm-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setLitellmResolverForTests(null));
const RUNNER = join(import.meta.dir, "fixtures/own-route-litellm/run.py");

function helper(models: Array<{ model: string; api_base?: string }>, env: Record<string, string> = {}): LitellmAnswer {
  const child = spawnSync("python3", [RUNNER], { input: JSON.stringify({ models }), encoding: "utf8", env: { PYTHONDONTWRITEBYTECODE: "1", PATH: process.env.PATH ?? "", ...env } });
  expect(child.status, child.stderr).toBe(0);
  const line = child.stdout.split("\n").find((text) => text.startsWith("{\"codemux_own_route\""))!;
  return (JSON.parse(line) as { codemux_own_route: LitellmAnswer }).codemux_own_route;
}
const upstream = (model: string, api_base?: string, env: Record<string, string> = {}) =>
  helper([{ model, ...(api_base === undefined ? {} : { api_base }) }], env).entries[0]!;

// One case per provider shape recorded from the real library.
const SHAPES: Array<[string, string | undefined, Record<string, string>, string]> = [
  ["openai/gpt-4o", undefined, {}, "https://api.openai.com/v1"],
  ["gpt-4o", undefined, {}, "https://api.openai.com/v1"],
  ["openai/local", undefined, { OPENAI_API_BASE: "http://127.0.0.1:8001/v1" }, "http://127.0.0.1:8001/v1"],
  ["openai/local", "https://gateway.test/v1", { OPENAI_API_BASE: "http://127.0.0.1:8001/v1" }, "https://gateway.test/v1"],
  ["groq/llama", undefined, {}, "https://api.groq.com/openai/v1"],
  ["deepseek/deepseek-chat", undefined, {}, "https://api.deepseek.com/beta"],
  ["openrouter/openai/gpt-4o", undefined, {}, "https://openrouter.ai/api/v1"],
  ["hosted_vllm/m", undefined, { HOSTED_VLLM_API_BASE: "http://127.0.0.1:8001/v1" }, "http://127.0.0.1:8001/v1"],
  // Mistral's path gains /v1, so the base the meter forwards to has none.
  ["mistral/mistral-large-latest", undefined, {}, "https://api.mistral.ai"],
  // Anthropic: the data-file GET before the model request is not the endpoint.
  ["anthropic/claude-sonnet-4-5", undefined, {}, "https://api.anthropic.com"],
  ["anthropic/claude-sonnet-4-5", undefined, { ANTHROPIC_API_BASE: "https://proxy.test/anthropic" }, "https://proxy.test/anthropic"],
  ["gemini/gemini-2.5-pro", undefined, {}, "https://generativelanguage.googleapis.com/v1beta"],
  // Azure: the query string of the request is not part of the base.
  ["azure/deployment", "https://resource.openai.azure.com", {}, "https://resource.openai.azure.com"],
  ["ollama_chat/llama3", undefined, {}, "http://localhost:11434"],
];
for (const [model, base, env, expected] of SHAPES) {
  test(`helper: ${model}${base === undefined ? "" : ` with base ${base}`}${Object.keys(env).length > 0 ? ` under ${Object.keys(env).join(",")}` : ""} goes to ${expected}`, () => {
    expect(upstream(model, base, env).upstream).toBe(expected);
  });
}

test("helper: the answer names the path litellm adds to a base URL", () => {
  expect(upstream("mistral/m").path).toBe("/v1/chat/completions");
  expect(upstream("gemini/gemini-2.5-pro").path).toBe("/models/gemini-2.5-pro:generateContent");
  expect(upstream("ollama_chat/llama3").path).toBe("/api/chat");
  // Ollama's own API is a format the meter reads (provider-meter/wire-other.ts).
  expect(litellmRoute("OpenHands", helper([{ model: "ollama_chat/llama3" }]))).toEqual({ upstream: "http://localhost:11434" });
  expect(upstream("openai/gpt-4o").wire_model).toBe("gpt-4o");
  expect(upstream("gemini/gemini-2.5-pro").wire_model).toBeUndefined();
});

test("helper: a model litellm sends nowhere on a key alone has an error and no endpoint", () => {
  expect(upstream("azure/deployment")).toEqual({ model: "azure/deployment", provider: "azure", error: "litellm builds no request for it from a key alone" });
  expect(upstream("vertex_ai/gemini-2.5-pro").error).toBe("litellm builds no request for it from a key alone");
  expect(upstream("nonsense")).toEqual({ model: "nonsense", error: "litellm names no provider for it (BadRequestError)" });
});

test("helper: a base URL with a user name or a password yields no endpoint", () => {
  expect(upstream("openai/m", "https://user:secret@gateway.test/v1").upstream).toBeUndefined();
});

test("helper: the file names no key and prints none", () => {
  const source = readFileSync(LITELLM_HELPER_PATH, "utf8");
  expect(source).toContain("PLACEHOLDER_KEY");
  expect(source).not.toMatch(/environ\[|getenv\(|os\.environ\.get/);
  const child = spawnSync("python3", [RUNNER], { input: JSON.stringify({ models: [{ model: "openai/m" }] }), encoding: "utf8",
    env: { PYTHONDONTWRITEBYTECODE: "1", PATH: process.env.PATH ?? "", OPENAI_API_KEY: "synthetic-key-that-must-not-appear" } });
  expect(child.stdout).not.toContain("synthetic-key-that-must-not-appear");
});

test("route: one endpoint for every model of the run, else the reason", () => {
  const entry = (model: string, upstream: string, provider = "openai") => ({ model, provider, upstream });
  expect(litellmRoute("Aider", { entries: [entry("a", "https://api.openai.com/v1"), entry("b", "https://api.openai.com/v1/")] })).toEqual({ upstream: "https://api.openai.com/v1" });
  expect(litellmRoute("Aider", null)).toBeNull();
  expect(litellmRoute("Aider", { entries: [] })).toBeNull();
  const unknown = (answer: Parameters<typeof litellmRoute>[1]) => { const route = litellmRoute("Aider", answer); return route !== null && "unknown" in route ? route.unknown : ""; };
  expect(unknown({ failed: "the helper did not finish" })).toBe("the helper did not finish");
  // Different endpoints: one route per model, behind the placeholder base of a routed meter.
  expect(litellmRoute("Aider", { entries: [{ ...entry("anthropic/a", "https://api.anthropic.com", "anthropic"), path: "/v1/messages", wire_model: "a" },
    { ...entry("openai/b", "https://two.test/v1"), path: "/chat/completions", wire_model: "b" }] })).toEqual({ upstream: "http://codemux-routed.invalid", routes: [
    { upstream: "https://api.anthropic.com", path: "/v1/messages", model: "a" }, { upstream: "https://two.test/v1", path: "/chat/completions", model: "b" }] });
  // A provider that takes its base URL as the whole request URL leaves no path to route by.
  expect(unknown({ entries: [{ ...entry("cohere/c", "https://api.cohere.com/v2/chat", "cohere"), path: "" }, { ...entry("openai/b", "https://two.test/v1"), path: "/chat/completions" }] }))
    .toMatch(/cohere takes its base URL as the whole request URL/);
  // Alone, it has a route: the base URL's own path is the request path.
  expect(litellmRoute("Aider", { entries: [{ ...entry("cohere/c", "https://api.cohere.com/v2/chat", "cohere"), path: "" }] })).toEqual({ upstream: "https://api.cohere.com/v2/chat" });
  expect(unknown({ entries: [{ model: "vertex_ai/g", provider: "vertex_ai", error: "litellm builds no request for it from a key alone" }] })).toMatch(/for the model vertex_ai\/g, litellm builds no request/);
  expect(unknown({ entries: [entry("bedrock/x", "https://bedrock-runtime.us-west-2.amazonaws.com", "bedrock")] })).toMatch(/signs each request for its own host/);
  expect(unknown({ entries: [entry("sagemaker/x", "https://runtime.sagemaker.us-east-1.amazonaws.com", "sagemaker_chat")] })).toMatch(/signs each request/);
  expect(unknown({ entries: [entry("a", "https://api.openai.com/v1")], shared_extra_params: true })).toMatch(/define aider\/extra_params/);
  expect(unknown({ entries: [entry("a", "https://gw.test/v1?key=1")] })).toMatch(/not a plain http\(s\) URL/);
  // The path litellm adds must be a model request of a wire the meter reads.
  const pathed = (path: string) => ({ entries: [{ model: "m", provider: "p", upstream: "https://p.test", path }] });
  for (const path of ["/chat/completions", "/v1/messages", "/models/g:generateContent", "/openai/deployments/d/chat/completions?api-version=1", "/responses"]) {
    expect(litellmRoute("Aider", pathed(path))).toEqual({ upstream: "https://p.test" });
  }
  expect(litellmRoute("Aider", pathed("/api/chat"))).toEqual({ upstream: "https://p.test" });
  expect(unknown(pathed("/embed"))).toBe("the model m is served by p, whose requests (/embed) are in a format the meter does not read");
  expect(unknown(pathed(""))).toMatch(/whose requests \(\/\) are in a format/);
});

/** A console script whose interpreter is a stand-in that records its input and prints `answer`. */
function installed(name: string, answer: string, status = 0): { bin: string; record: string } {
  const dir = mkdtempSync(join(root, "bin-"));
  const record = join(dir, "record.json");
  const python = join(dir, "python3");
  writeFileSync(python, `#!/bin/sh\n{ printf '%s\\n' "$@"; echo ---; /bin/cat; echo; echo "---HOME=$HOME KEY=$OPENAI_API_KEY OTHER=$UNRELATED"; } > ${record}\nprintf '%s\\n' '${answer}'\nexit ${status}\n`);
  chmodSync(python, 0o755);
  writeFileSync(join(dir, name), `#!${python}\nimport sys\n`);
  chmodSync(join(dir, name), 0o755);
  return { bin: dir, record };
}

test("launcher: the console script's interpreter runs the helper, isolated, with the query on stdin", () => {
  setLitellmResolverForTests(runLitellmHelper);
  const { bin, record } = installed("aider", "{\"codemux_own_route\": {\"entries\": [{\"model\": \"gpt-4o\", \"provider\": \"openai\", \"upstream\": \"https://api.openai.com/v1\"}]}}");
  const cwd = mkdtempSync(join(root, "cwd-"));
  // A HOME that exists: on macOS the guarded spawn links the account keychain into the child's
  // HOME before it starts the helper, and refuses a HOME it cannot create (/home is not writable there).
  const home = mkdtempSync(join(root, "home-"));
  const answer = resolveLitellm({ script: "aider", environment: { PATH: bin, HOME: home, OPENAI_API_KEY: "k" }, cwd,
    aider: { model: "gpt-4o", settings_file: "/s.yml", isolated: false } });
  expect(answer).toEqual({ entries: [{ model: "gpt-4o", provider: "openai", upstream: "https://api.openai.com/v1" }] });
  const seen = readFileSync(record, "utf8");
  expect(seen.split("\n").slice(0, 2)).toEqual(["-I", LITELLM_HELPER_PATH]);
  expect(seen).toContain("{\"aider\":{\"model\":\"gpt-4o\",\"settings_file\":\"/s.yml\",\"isolated\":false}}");
  expect(seen).toContain(`---HOME=${home} KEY=k OTHER=`);
});

test("launcher: no installed harness is null; a helper that fails or prints no answer is a reason", () => {
  setLitellmResolverForTests(runLitellmHelper);
  expect(resolveLitellm({ script: "openhands", environment: { PATH: mkdtempSync(join(root, "empty-")) }, models: [] })).toBeNull();
  const failing = installed("openhands", "", 3);
  expect(resolveLitellm({ script: "openhands", environment: { PATH: failing.bin }, models: [{ model: "x" }] }))
    .toEqual({ failed: "openhands's own litellm gave no endpoint (the helper ended with status 3)" });
  const silent = installed("openhands", "not the answer");
  expect(resolveLitellm({ script: "openhands", environment: { PATH: silent.bin }, models: [{ model: "y" }] })).toHaveProperty("failed");
  const dir = mkdtempSync(join(root, "noshebang-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "aider"), "#!/bin/bash\necho\n"); chmodSync(join(dir, "aider"), 0o755);
  expect(resolveLitellm({ script: "aider", environment: { PATH: dir }, models: [] })).toEqual({ failed: "the aider command names no Python interpreter codemux can start" });
});

test("launcher: one question is asked once in a process", () => {
  let calls = 0;
  setLitellmResolverForTests(() => { calls += 1; return { entries: [] }; });
  const query = { script: "aider" as const, environment: { PATH: "/x" }, models: [{ model: "m" }] };
  resolveLitellm(query); resolveLitellm({ ...query }); resolveLitellm({ ...query, models: [{ model: "other" }] });
  expect(calls).toBe(2);
});
