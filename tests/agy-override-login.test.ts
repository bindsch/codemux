// A key in the environment never replaces agy's sign-in; a provider override
// does (review of 2026-12-28): a run that does not use the sign-in is not
// given it. The table over every harness is tests/login-grant-table.test.ts.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HARNESS_AUTH_ENV_NAMES, isCredentialEnvName } from "../src/credential-env-names.js";
import { grantsAgyFileToken, usesOperatorLogin } from "../src/sandbox-login-policy.js";
import { callerHarnessHomeAuthEnvironment, callerHarnessHomeWithoutLogin, openCallerHarnessHome } from "../src/session/harness-home.js";

const KEYS = { GEMINI_API_KEY: "synthetic-api-key", GOOGLE_API_KEY: "synthetic-api-key" };

test("an agy caller home keeps the sign-in with keys set, and not under a provider override", () => {
  for (const env of [{}, KEYS]) {
    for (const override of [false, true]) expect(callerHarnessHomeWithoutLogin("agy", env, override)).toBe(override);
  }
});

test("another harness links no native login under an override or with its own key", () => {
  expect(callerHarnessHomeWithoutLogin("gemini", {}, false)).toBe(false);
  expect(callerHarnessHomeWithoutLogin("gemini", {}, true)).toBe(true);
  expect(callerHarnessHomeWithoutLogin("gemini", KEYS, false)).toBe(true);
  expect(callerHarnessHomeWithoutLogin("gemini", KEYS, true)).toBe(true);
  expect(callerHarnessHomeWithoutLogin("codex", { CODEX_API_KEY: "synthetic-api-key" }, false)).toBe(true);
});

test("the session launch judges the login with that one function", () => {
  const launch = readFileSync(join(import.meta.dir, "../src/session/cli-launch.ts"), "utf8");
  expect(launch).toContain("const apiKeyAuth = callerHarnessHomeWithoutLogin(agentId, process.env, override !== null);");
});

test("no key is agy's authentication, and the two Google names are still credential names", () => {
  expect(HARNESS_AUTH_ENV_NAMES.agy).toEqual([]);
  expect(callerHarnessHomeAuthEnvironment("agy", KEYS)).toEqual({});
  for (const name of Object.keys(KEYS)) expect(isCredentialEnvName(name)).toBe(true);
});

test("the sandbox grant does not read the override's key either", () => {
  // The override puts GEMINI_API_KEY in the child's environment and exempts it from the scrub.
  const options = { agentId: "agy" as const, scrubEnv: true, keepEnv: ["GEMINI_API_KEY"] };
  expect(usesOperatorLogin(options, KEYS)).toBe(true);
  expect(grantsAgyFileToken(options, KEYS)).toBe(true);
  // The launch's own statement that an override is in force decides.
  expect(usesOperatorLogin({ ...options, providerOverride: true }, KEYS)).toBe(false);
  expect(grantsAgyFileToken({ ...options, providerOverride: true }, KEYS)).toBe(false);
});

// Review of the 2.3.1 merge, finding 1: openCallerHarnessHome judged the
// override again by itself and skipped agy's link.
test("opening a caller home under a provider override links neither agy's nor gemini's sign-in", () => {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/agy-override-home-")));
  try {
    for (const [agent, login] of [
      ["agy", ".gemini/antigravity-cli/antigravity-oauth-token"], ["gemini", ".gemini/oauth_creds.json"],
    ] as const) {
      const sourceHome = join(root, agent, "operator");
      const cwd = join(root, agent, "work");
      const dir = join(root, agent, "caller");
      for (const path of [cwd, dirname(join(sourceHome, login))]) mkdirSync(path, { recursive: true, mode: 0o700 });
      writeFileSync(join(sourceHome, login), "synthetic-login", { mode: 0o600 });
      // The two values cli-launch.ts passes for a session with an override.
      const home = openCallerHarnessHome({
        agent, dir, cwd, sourceHome, blockedPaths: [sourceHome], sourceEnv: { HOME: sourceHome },
        apiKeyAuth: callerHarnessHomeWithoutLogin(agent, {}, true), providerOverride: true,
      });
      home.verify();
      expect(existsSync(join(dir, login))).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
