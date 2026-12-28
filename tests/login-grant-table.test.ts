// A launch that does not use the operator's login is granted none: one table
// over harness, launch kind and authentication mode (review of 2026-12-28).
import { afterAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { AGY_FILE_TOKEN } from "../src/agy-auth.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { grantsAgyFileToken, grantsLoginStore, sandboxLoginUnavailable, usesOperatorLogin } from "../src/sandbox-login-policy.js";
import { resolveSandboxOptionsForAgent } from "../src/sandbox-policy.js";
import { populateAgySessionPrivateHome, verifyAgySessionPrivateHome } from "../src/session/agy-private-home.js";
import { callerHarnessHomeSharedLogins, callerHarnessHomeLogin, openCallerHarnessHome } from "../src/session/harness-home.js";
import { grantKimiSessionLogin } from "../src/session/kimi-account-home-grants.js";
import { AGENT_IDS } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/login-grant-table-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every login file or store a harness keeps in the operator's home. */
const LOGIN_FILES = [AGY_FILE_TOKEN, ".gemini/oauth_creds.json", ".gemini/google_accounts.json", ".credentials.json", "auth.json",
  ".aider/oauth-keys.env", ".cursor/auth.json", ".config/cursor/auth.json", ".factory/auth.json", ".kimi-code/credentials/kimi-code.json",
  ".local/share/opencode/auth.json", ".pi/agent/auth.json", ".qwen/oauth_creds.json"];

function operatorHome(name: string): string {
  const home = join(root, name);
  for (const file of LOGIN_FILES) {
    mkdirSync(dirname(join(home, file)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, file), "synthetic-login", { mode: 0o600 });
  }
  return home;
}

/** What `home` shares with the operator's login files: links into the
 * operator's home, hard links, and copies. The macOS keychain directory is
 * not the login; every private HOME links it so that no dialog opens
 * (src/darwin-keychain-home.ts). */
function sharedLogins(home: string, operator: string): string[] {
  const inodes = new Set(LOGIN_FILES.map((file) => statSync(join(operator, file)).ino));
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name), rel = relative(home, path);
      if (rel === "Library") continue;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) { if (readlinkSync(path).startsWith(operator)) found.push(rel); }
      else if (stat.isDirectory()) walk(path);
      else if (inodes.has(stat.ino) || readFileSync(path, "utf8").includes("synthetic-login")) found.push(rel);
    }
  };
  walk(home);
  return found.sort();
}

const KEYS = { GEMINI_API_KEY: "synthetic-key", GOOGLE_API_KEY: "synthetic-key" };
/** The authentication modes the table covers. */
const MODES = [
  { mode: "the operator's login", env: {}, override: false },
  { mode: "a key of another tool in the environment", env: KEYS, override: false },
  { mode: "a provider override", env: {}, override: true },
  { mode: "a provider override beside a key", env: KEYS, override: true },
] as const;
const FLAGS = [{}, { loginStore: true }, { strict: true }, { trust: "untrusted" as const }, { noLoginStore: true }];

for (const { mode, env, override } of MODES) {
  test(`run, check, session and TUI sandbox on ${mode}: the login is granted only to a launch that uses it`, () => {
    const home = operatorHome(`argv-${override}-${Object.keys(env).length}`);
    const token = join(home, AGY_FILE_TOKEN);
    for (const agent of AGENT_IDS) for (const flags of FLAGS) {
      const options = resolveSandboxOptionsForAgent(agent, "low", flags, override);
      const childEnv = { ...env, HOME: home };
      const uses = !override && (agent === "agy" || agent === "claude");
      expect([agent, usesOperatorLogin(options, childEnv)]).toEqual([agent, uses]);
      if (!uses) {
        expect(grantsLoginStore(options, childEnv)).toBe(false);
        expect(grantsAgyFileToken(options, childEnv)).toBe(false);
        expect(sandboxLoginUnavailable(options, childEnv, "darwin")).toBe(false);
      }
      const argv = buildScodeCommand(["/bin/true"], root, "low", options, "scode", childEnv, true, true, true, "linux");
      const named = argv.flatMap((value, index) => value === token ? [argv[index - 1]] : []);
      if (agent !== "agy") expect([agent, named]).toEqual([agent, []]);
      // A withheld token is blocked by its path, never granted.
      else if (!uses || "noLoginStore" in flags || "trust" in flags) expect(named).toEqual(["--block"]);
      else expect(named).not.toContain("--block");
      if (!uses) expect(argv).toContain("--no-login-store");
    }
  });
}

test("a caller's own home links no login under a provider override, for every harness", () => {
  for (const agent of AGENT_IDS) {
    const operator = operatorHome(`caller-${agent}-operator`);
    const cwd = join(root, `caller-${agent}-work`), dir = join(root, `caller-${agent}`);
    mkdirSync(cwd);
    const apiKeyAuth = callerHarnessHomeLogin(agent, {}, true, { dir, cwd }) === "none";
    expect([agent, apiKeyAuth]).toEqual([agent, true]);
    expect(callerHarnessHomeSharedLogins(agent, operator, { HOME: operator }, cwd, apiKeyAuth)).toEqual([]);
    openCallerHarnessHome({ agent, dir, cwd, blockedPaths: [operator], sourceHome: operator, sourceEnv: { HOME: operator },
      apiKeyAuth, providerOverride: true });
    expect([agent, sharedLogins(dir, operator)]).toEqual([agent, []]);
  }
});

const AGY_OVERRIDE = { CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:9", CODEMUX_AGY_PROVIDER_API_KEY: "synthetic-key" };

test("agy run and check: the private home links the sign-in only without an override", () => {
  for (const override of [false, true]) {
    const operator = operatorHome(`agy-run-${override}`);
    const adapter = new AgyAdapter({ HOME: operator, PATH: process.env.PATH, ...(override ? AGY_OVERRIDE : {}) });
    const context = adapter.prepareRun({ agent: "agy", prompt: "x", autonomy: "read-only", hermetic: true, cwd: root, sandboxed: true });
    try {
      const linked = existsSync(join(context.agyProbe!.home!, AGY_FILE_TOKEN));
      expect(linked).toBe(!override);
    } finally { adapter.cleanupRunSync(context, true); }
  }
});

test("agy session: no link under an override, and a later turn without it gains the link", () => {
  const operator = operatorHome("agy-session");
  const dir = join(root, "agy-session-home");
  mkdirSync(dir, { mode: 0o700 });
  const environment = { HOME: operator };
  populateAgySessionPrivateHome(dir, { environment, platform: "linux", providerOverride: true });
  expect(sharedLogins(dir, operator)).toEqual([]);
  expect(verifyAgySessionPrivateHome(dir, { environment, platform: "linux", providerOverride: true })).toBe("native");
  expect(sharedLogins(dir, operator)).toEqual([]);
  verifyAgySessionPrivateHome(dir, { environment, platform: "linux" });
  expect(readlinkSync(join(dir, AGY_FILE_TOKEN))).toBe(join(operator, AGY_FILE_TOKEN));
});

test("Kimi session: the login directories in a blocked account home are granted only without an override", () => {
  const account = join(root, "kimi-account"), brand = join(root, "kimi-stand-in", ".kimi-code");
  for (const name of ["credentials", "oauth"]) {
    mkdirSync(join(account, ".kimi-code", name), { recursive: true });
    mkdirSync(brand, { recursive: true });
    symlinkSync(join(account, ".kimi-code", name), join(brand, name), "dir");
  }
  for (const flags of FLAGS) for (const override of [false, true]) {
    const options = resolveSandboxOptionsForAgent("kimi", "low", flags, override);
    grantKimiSessionLogin(options, { HOME: dirname(brand) }, brand, [account]);
    expect(options.harnessStateDirs ?? []).toEqual(override ? [] : ["credentials", "oauth"].map((name) => join(account, ".kimi-code", name)));
  }
});

test("every caller in src/ states whether the launch runs on a provider override", () => {
  const source = join(import.meta.dir, "../src");
  const calls: string[] = [];
  for (const file of readdirSync(source, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"))) {
    const text = readFileSync(join(source, file), "utf8");
    for (const match of text.matchAll(/(?<!function )\bresolveSandboxOptionsForAgent\(/g)) {
      calls.push(file);
      let depth = 1, end = match.index + match[0].length;
      for (; depth > 0; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
      expect([file, text.slice(match.index, end)]).toEqual([file, expect.stringMatching(/(?:providerOverride\(\)|override) !== null\)$/)]);
    }
  }
  expect(calls.length).toBeGreaterThanOrEqual(5);
});
