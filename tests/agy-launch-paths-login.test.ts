// For agy the operator's sign-in is always the route (2.3.0): every launch
// path links and grants the same login with and without GEMINI_API_KEY or
// GOOGLE_API_KEY in the environment, and nothing a sandboxed agent can
// write changes the grant. One table of launch paths; each row is launched
// once per environment from the same operator home and the results must be
// equal. Stand-in homes only: nothing here starts agy.
import { afterEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyAdapter, markAgyIsolationProbe } from "../src/adapters/agy.js";
import { AGY_FILE_TOKEN } from "../src/agy-auth.js";
import { AGY_PROBE_MODES, type AgyProbeMode } from "../src/agy-isolation-probe.js";
import { applyAgyIsolationSandboxBlocks } from "../src/launch/agy-isolation-sandbox.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { grantsAgyFileToken, grantsLoginStore, usesOperatorLogin } from "../src/sandbox-login-policy.js";
import { resolveSandboxOptionsForAgent } from "../src/sandbox-policy.js";
import { populateAgySessionPrivateHome, verifyAgySessionPrivateHome } from "../src/session/agy-private-home.js";
import { prepareAgySessionRunHome } from "../src/session/agy-run-home.js";
import { callerHarnessHomeApiKeyAuth } from "../src/session/harness-home.js";
import type { RunRequest } from "../src/types.js";
import { cleanupAgyIsolation, setup } from "./helpers/agy-isolation-setup.js";

afterEach(cleanupAgyIsolation);

const ENVIRONMENTS = [
  { name: "no key", keys: {} },
  { name: "GEMINI_API_KEY", keys: { GEMINI_API_KEY: "synthetic-api-key" } },
  { name: "GOOGLE_API_KEY", keys: { GOOGLE_API_KEY: "synthetic-api-key" } },
  { name: "both keys", keys: { GEMINI_API_KEY: "synthetic-api-key", GOOGLE_API_KEY: "synthetic-api-key" } },
] as const;

/** One operator home with a saved sign-in, used by every environment of a row. */
function operator() {
  const { home, request } = setup(false);
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
  const token = join(home, AGY_FILE_TOKEN);
  writeFileSync(token, "synthetic token");
  writeFileSync(join(home, ".gemini/GEMINI.md"), "synthetic instructions");
  // The operator's own settings select the key for agy. Codemux must not care.
  writeFileSync(join(home, ".gemini/antigravity-cli/settings.json"), '{"modelProvider":"gemini"}');
  return { home, request, token };
}
type Operator = ReturnType<typeof operator> & { env: NodeJS.ProcessEnv; adapter: AgyAdapter };

interface Launch {
  options: SandboxOptions;
  /** The private home, or null where the launch runs in the operator's own (tui). */
  home: string | null;
  cleanup?: () => void | Promise<void>;
}

/** What a launch gives its child, with the private home's name taken out
 * so that two launches of the same path compare equal. */
async function grant(op: Operator, launch: Launch) {
  try {
    const argv = buildScodeCommand(["/bin/echo", "synthetic"], undefined, "read-only", launch.options, "scode",
      op.env, true, true, true, "linux");
    const scode = argv.map((value) => launch.home === null ? value : value.split(launch.home).join("<private home>"));
    const link = launch.home === null ? null
      : lstatSync(join(launch.home, AGY_FILE_TOKEN), { throwIfNoEntry: false })?.isSymbolicLink()
        ? readlinkSync(join(launch.home, AGY_FILE_TOKEN)) : "no link";
    return {
      scode, link,
      operatorLogin: usesOperatorLogin(launch.options, op.env),
      tokenGranted: grantsAgyFileToken(launch.options, op.env),
      loginStore: grantsLoginStore({ ...launch.options, loginStore: true }, op.env),
      tokenAllowed: argv.some((value, index) => value === op.token && argv[index - 1] === "--allow"),
    };
  } finally { await launch.cleanup?.(); }
}

function run(op: Operator, variant: Partial<RunRequest>, request: RunRequest = { ...op.request, ...variant }): Launch {
  const options = resolveSandboxOptionsForAgent("agy", "read-only");
  const context = op.adapter.prepareRun(request, options.trust, options);
  const { home, operatorHome } = context.agyProbe!;
  // The blocks launch.ts adds for an isolated run.
  if ((request.hermetic || request.tools === "none") && context.agyProbe!.diagnostic !== true) {
    applyAgyIsolationSandboxBlocks(options, { realStateRoot: join(operatorHome!, ".gemini"), privateHome: home! });
  }
  return { options, home: home!, cleanup: () => op.adapter.cleanupRunSync(context) };
}

/** A check probe as agy-isolation-probe.ts builds it, over a planted home. */
function probe(op: Operator, mode: AgyProbeMode): Launch {
  const planted = join(op.home, `planted-${mode}`);
  mkdirSync(join(planted, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(planted, ".gemini/antigravity-cli/settings.json"), '{"mcpServers":{}}');
  const request: RunRequest = { ...op.request };
  markAgyIsolationProbe(request, mode, planted);
  request.hermetic = mode === "hermetic";
  if (mode === "tools") request.tools = "none";
  return run(op, {}, request); // the same object: the registration is keyed on it
}

/** A hermetic session home, then whatever `between` does to it, then a resume. */
function session(op: Operator, between?: (dir: string) => void, resume = between !== undefined): Launch {
  const dir = join(op.home, `session-${Object.keys(op.env).join("-")}`);
  mkdirSync(dir);
  const homeOptions = { environment: op.env, platform: "linux" as const };
  populateAgySessionPrivateHome(dir, homeOptions);
  between?.(dir);
  if (resume) verifyAgySessionPrivateHome(dir, homeOptions);
  const options = resolveSandboxOptionsForAgent("agy", "read-only");
  applyAgyIsolationSandboxBlocks(options, { realStateRoot: join(op.home, ".gemini"), privateHome: dir });
  return { options, home: dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function plainSession(op: Operator): Launch {
  const options = resolveSandboxOptionsForAgent("agy", "read-only");
  const prepared = prepareAgySessionRunHome(op.adapter, op.request, options, false, false);
  return { options, home: prepared.context!.agyProbe!.home!, cleanup: prepared.cleanup };
}

const marker = (dir: string) => join(dir, ".codemux-login");
const privateSettings = (dir: string) => join(dir, ".gemini/antigravity-cli/settings.json");

const PATHS: { name: string; launch: (op: Operator) => Launch }[] = [
  { name: "run, plain", launch: (op) => run(op, {}) },
  { name: "run, plain at medium autonomy", launch: (op) => run(op, { autonomy: "medium" }) },
  { name: "run --hermetic", launch: (op) => run(op, { hermetic: true }) },
  { name: "run --tools none", launch: (op) => run(op, { tools: "none" }) },
  { name: "run --hermetic --tools none", launch: (op) => run(op, { hermetic: true, tools: "none" }) },
  ...AGY_PROBE_MODES.map((mode) => ({ name: `check probe: ${mode}`, launch: (op: Operator) => probe(op, mode) })),
  { name: "session --hermetic, created", launch: (op) => session(op) },
  { name: "session --hermetic, resumed", launch: (op) => session(op, () => {}) },
  // What a sandboxed agent can write between turns: its own settings. (Its
  // marker too: that can only refuse the resume, see the test below.)
  { name: "session --hermetic, resumed after the agent selected the key in its settings", launch: (op) =>
    session(op, (dir) => writeFileSync(privateSettings(dir), '{"modelProvider":"gemini"}')) },
  { name: "session, plain (a run home per turn)", launch: plainSession },
  { name: "tui (the operator's own home)", launch: () => ({ options: resolveSandboxOptionsForAgent("agy", "read-only"), home: null }) },
  { name: "tui with --sandbox-login-store", launch: () =>
    ({ options: resolveSandboxOptionsForAgent("agy", "read-only", { loginStore: true }), home: null }) },
];

test.each(PATHS)("$name: the same login with and without a key in the environment", async (path) => {
  const base = operator();
  const grants = [];
  for (const environment of ENVIRONMENTS) {
    const env = { HOME: base.home, ...environment.keys };
    const op: Operator = { ...base, env, adapter: new AgyAdapter(env) };
    grants.push(await grant(op, path.launch(op)));
  }
  const [withoutKey, ...withKey] = grants;
  // The sign-in is linked (where there is a private home) and granted.
  expect(withoutKey).toMatchObject({ operatorLogin: true, tokenGranted: true, loginStore: true, tokenAllowed: true });
  if (withoutKey!.link !== null) expect(withoutKey!.link).toBe(base.token);
  // A key changes nothing: not the policy, not the home, not one scode argument.
  for (const other of withKey) expect(other).toEqual(withoutKey!);
});

test("a home marked api-key is refused on resume in every environment: a pre-2.3.0 home, or a marker the agent rewrote", () => {
  const base = operator();
  for (const environment of ENVIRONMENTS) {
    const env = { HOME: base.home, ...environment.keys };
    const op: Operator = { ...base, env, adapter: new AgyAdapter(env) };
    for (const before of [
      (dir: string) => { rmSync(join(dir, AGY_FILE_TOKEN)); writeFileSync(marker(dir), "api-key"); },
      (dir: string) => writeFileSync(marker(dir), "api-key"),
    ]) {
      const dir = join(base.home, `session-${Object.keys(env).join("-")}`);
      // The marker never widens a grant: the only thing it can do is refuse.
      expect(() => session(op, before)).toThrow("created by an earlier codemux on an API key");
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the operator's settings do not change the grant either: with and without modelProvider", async () => {
  const base = operator();
  const env = { HOME: base.home, GEMINI_API_KEY: "synthetic-api-key" };
  const op: Operator = { ...base, env, adapter: new AgyAdapter(env) };
  const selected = await grant(op, run(op, { hermetic: true }));
  rmSync(join(base.home, ".gemini/antigravity-cli/settings.json"));
  expect(await grant(op, run(op, { hermetic: true }))).toEqual(selected);
});

test("a --harness-home agy session links the sign-in whatever keys are set; other agents keep their key rule", () => {
  for (const environment of ENVIRONMENTS) expect(callerHarnessHomeApiKeyAuth("agy", environment.keys)).toBe(false);
  // A key that is another harness's own authentication still counts there.
  expect(callerHarnessHomeApiKeyAuth("cursor", { CURSOR_API_KEY: "synthetic-api-key" })).toBe(true);
});

test("only the operator's own flags withhold the sign-in", () => {
  const env = { HOME: "/synthetic", GEMINI_API_KEY: "synthetic-api-key" };
  expect(grantsAgyFileToken({ agentId: "agy" }, env)).toBe(true);
  expect(grantsAgyFileToken({ agentId: "agy", noLoginStore: true }, env)).toBe(false);
  expect(grantsAgyFileToken({ agentId: "agy", trust: "untrusted" }, env)).toBe(false);
  expect(grantsLoginStore({ agentId: "agy" }, env)).toBe(false); // the Keychain still needs the opt-in
  expect(grantsLoginStore({ agentId: "agy", loginStore: true }, env)).toBe(true);
});

test("an unknown login marker still refuses the resume, with a message that names it", () => {
  const base = operator();
  const dir = join(base.home, "session-unknown");
  mkdirSync(dir);
  const options = { environment: { HOME: base.home }, platform: "linux" as const };
  populateAgySessionPrivateHome(dir, options);
  writeFileSync(marker(dir), "unknown-arm");
  expect(() => verifyAgySessionPrivateHome(dir, options)).toThrow("an unknown login marker");
});
