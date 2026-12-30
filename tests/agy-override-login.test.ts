// For agy the operator's sign-in is always linked into a caller-owned home,
// also beside a provider override. The other harnesses keep their rule: an
// override or a key in the environment means no native login is linked.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { callerHarnessHomeWithoutLogin, openCallerHarnessHome } from "../src/session/harness-home.js";

const KEYS = { GEMINI_API_KEY: "synthetic-api-key", GOOGLE_API_KEY: "synthetic-api-key" };

test("only agy keeps the native login under a provider override or a key", () => {
  for (const override of [true, false]) {
    for (const keys of [{}, KEYS]) {
      expect(callerHarnessHomeWithoutLogin("agy", keys, override)).toBe(false);
      expect(callerHarnessHomeWithoutLogin("gemini", keys, override)).toBe(override || keys === KEYS);
    }
  }
});

test("the session launch judges the login with that one function", () => {
  const launch = readFileSync(join(import.meta.dir, "../src/session/cli-launch.ts"), "utf8");
  expect(launch).toContain("const apiKeyAuth = callerHarnessHomeWithoutLogin(agentId, { ...process.env, ...baseEnvironment.auth }, override !== null);");
});

// Review of the 2.3.1 merge, finding 1: openCallerHarnessHome judged the
// override again by itself and skipped agy's link.
test("opening a caller home under a provider override links agy's sign-in, and gemini's not", () => {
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
      expect(existsSync(join(dir, login))).toBe(agent === "agy");
      if (agent === "agy") expect(readFileSync(join(dir, login), "utf8")).toBe("synthetic-login");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
