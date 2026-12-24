/**
 * Review 12, K1 and its audit. A private home is writable by the sandboxed
 * child that ran in it, and codemux opens it again from outside the
 * sandbox on a later turn or a resume. Each case below plants a symlink
 * where codemux expects a directory of the home and runs the codemux step
 * that lists, removes, rewrites or links by path. Before the guards
 * (src/own-directory.ts) every step changed the directory the link named.
 * Fixture trees only: no harness and no model is started.
 */
import { afterAll, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_FILE_TOKEN, AGY_NATIVE_PATHS } from "../src/agy-auth.js";
import { prepareKimiAuthState } from "../src/kimi-auth-state.js";
import { enforceKimiSessionDenyPolicy, relinkKimiSessionHome } from "../src/kimi-hermetic.js";
import { openKimiStrictSessionHome, populateKimiPolicySessionHome } from "../src/kimi-run-policy.js";
import { migrateLegacyAgyHome } from "../src/session/agy-legacy-home.js";
import type { CallerHarnessHome } from "../src/session/harness-home.js";
import { prepareOpenCodeCallerTurnContext } from "../src/session/opencode-home.js";
import { openPiDenyDirectory, PI_DENY_EXTENSION_NAME } from "../src/session/pi-deny.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/link-guards-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Planted {
  /** The codemux step, run from outside the sandbox. */
  act: () => void;
  /** The refusal's text; undefined for a step that fails without a throw. */
  refusal?: string;
}

/** A directory outside every home, with the entries a case needs. */
function victimOf(base: string, files: Record<string, string> = {}, links: Record<string, string> = {}): string {
  const victim = join(base, "victim");
  mkdirSync(victim);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(victim, name), text, { mode: 0o600 });
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(victim, name));
  return victim;
}

/** A Kimi session home whose `.kimi-code` now points at `victim`. */
function kimiSession(base: string, victim: string): { brand: string; session: string } {
  const brand = join(base, ".kimi-code");
  mkdirSync(join(brand, "credentials"), { recursive: true });
  writeFileSync(join(brand, "device_id"), "operator-device");
  writeFileSync(join(brand, "config.toml"), 'default_model = "example"\n');
  const session = join(base, "session");
  mkdirSync(session);
  populateKimiPolicySessionHome(session, brand);
  rmSync(join(session, ".kimi-code"), { recursive: true });
  symlinkSync(victim, join(session, ".kimi-code"));
  return { brand, session };
}

const REAL = "is not a real directory";
const cases: Record<string, (base: string) => Planted & { victim: string }> = {
  "kimi strict resume removes links": (base) => {
    const victim = victimOf(base, {}, { tool: "/bin/sh" });
    const { brand, session } = kimiSession(base, victim);
    return { victim, refusal: REAL, act: () => openKimiStrictSessionHome({ sandbox: { strict: true }, login: true }, brand, session, false) };
  },
  "kimi resume links the refresh-lock directory": (base) => {
    const victim = victimOf(base, {}, { credentials: join(base, ".kimi-code", "credentials") });
    const { brand, session } = kimiSession(base, victim);
    return { victim, refusal: REAL, act: () => relinkKimiSessionHome(session, brand) };
  },
  "kimi deny policy rewrites config.toml": (base) => {
    const victim = victimOf(base, { "config.toml": 'name = "another tool"\n' });
    const { session } = kimiSession(base, victim);
    return { victim, refusal: REAL, act: () => enforceKimiSessionDenyPolicy(join(session, ".kimi-code")) };
  },
  "kimi device state is copied into the home": (base) => {
    const victim = victimOf(base);
    const { brand, session } = kimiSession(base, victim);
    return { victim, refusal: REAL, act: () => { prepareKimiAuthState(brand, join(session, ".kimi-code")); } };
  },
  "opencode caller home takes the provider configuration": (base) => {
    const victim = victimOf(base);
    const home = join(base, "caller");
    mkdirSync(join(home, ".local", "share"), { recursive: true });
    symlinkSync(victim, join(home, ".local", "share", "opencode"));
    const caller = { dir: home, callerOwned: true, environment: {}, verify: () => {} } as unknown as CallerHarnessHome;
    return { victim, refusal: REAL, act: () => { prepareOpenCodeCallerTurnContext(caller,
      { baseUrl: "https://provider.invalid/v1", apiKey: "synthetic", model: "synthetic-model" }, undefined, ["opencode", "run"]); } };
  },
  "pi deny directory is removed at exit": (base) => {
    const victim = victimOf(base, { [PI_DENY_EXTENSION_NAME]: "another session's file" });
    const deny = openPiDenyDirectory(join(base, "registry", "sessions.json"));
    deny.write();
    renameSync(join(deny.directory, ".codemux"), join(deny.directory, "moved"));
    symlinkSync(victim, join(deny.directory, ".codemux"));
    return { victim, act: () => deny.remove() };
  },
  "agy 2.0.x home migration off macOS removes the preference file": (base) => {
    const victim = victimOf(base, { "com.apple.security.plist": "another home's preferences" });
    const source = join(base, "operator"), home = join(base, "agy-home");
    mkdirSync(join(source, ".gemini/antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, AGY_FILE_TOKEN), "a stale copied token", { mode: 0o600 });
    writeFileSync(join(home, ".codemux-login"), "token", { mode: 0o600 });
    mkdirSync(join(home, "Library"));
    expect(AGY_NATIVE_PATHS[1]).toBe("Library/Preferences/com.apple.security.plist");
    symlinkSync(victim, join(home, "Library", "Preferences"));
    return { victim, refusal: "where it needs its own directory", act: () => { migrateLegacyAgyHome(home, source, "linux"); } };
  },
};

/** Names, kinds and file contents of a directory, one level deep. */
function snapshot(directory: string): string[] {
  return readdirSync(directory).sort().map((name) => {
    const stat = lstatSync(join(directory, name));
    return `${name}:${stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : readFileSync(join(directory, name), "utf8")}`;
  });
}

test.each(Object.keys(cases))("a link planted in a private home is not followed: %s", (name) => {
  const base = mkdtempSync(join(root, "case-"));
  const planted = cases[name]!(base);
  const before = snapshot(planted.victim);
  if (planted.refusal === undefined) planted.act();
  else expect(planted.act).toThrow(planted.refusal);
  expect(snapshot(planted.victim)).toEqual(before);
});
