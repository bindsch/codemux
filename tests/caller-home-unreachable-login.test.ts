// Review of 2026-12-28: the harness of an earlier session can take away the
// access to a directory of the caller-owned home. The login in it then looked
// absent, and an override session started with the login still there.
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGY_FILE_TOKEN, AGY_UNIFIED_SESSION_MARKER } from "../src/agy-auth.js";
import { withdrawLogin } from "../src/home-login-withdraw.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import type { AgentId } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const roots: string[] = [];
const closed: string[] = [];
afterEach(() => {
  for (const path of closed.splice(0)) if (existsSync(path)) chmodSync(path, 0o700);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
function put(path: string, text = "synthetic-login"): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/unreachable-login-")));
  roots.push(root);
  const operator = join(root, "operator"), cwd = join(root, "work"), dir = join(root, "caller");
  for (const path of [operator, cwd]) mkdirSync(path, { mode: 0o700 });
  const open = (agent: AgentId, sourceHome: string, more: { providerOverride?: boolean; loginOptional?: boolean } = {}) =>
    openCallerHarnessHome({ agent, dir, cwd, blockedPaths: [operator], sourceHome, sourceEnv: { HOME: operator }, apiKeyAuth: more.providerOverride === true, ...more });
  return { operator, dir, open };
}

test.each([0, 0o100, 0o200, 0o400])("a login in a directory with mode %p is withdrawn from another agent's override session", (mode) => {
  const f = fixture();
  put(join(f.operator, ".codex", "auth.json"));
  f.open("codex", join(f.operator, ".codex"));
  const parent = join(f.dir, ".codex");
  chmodSync(parent, mode);
  closed.push(parent);
  f.open("opencode", f.operator, { providerOverride: true });
  expect(statSync(parent).mode & 0o7777).toBe(0o700);
  expect(there(join(parent, "auth.json"))).toBe(false);
  expect(there(join(f.operator, ".codex", "auth.json"))).toBe(true);
});

test("the Antigravity token link and sign-in method below a closed directory are withdrawn", () => {
  const f = fixture();
  put(join(f.operator, AGY_FILE_TOKEN));
  put(join(f.operator, AGY_UNIFIED_SESSION_MARKER), "");
  f.open("agy", f.operator);
  expect(there(join(f.dir, AGY_FILE_TOKEN))).toBe(true);
  const top = join(f.dir, ".gemini");
  chmodSync(top, 0);
  closed.push(top);
  f.open("codex", join(f.operator, ".codex"), { providerOverride: true });
  expect(there(join(f.dir, AGY_FILE_TOKEN))).toBe(false);
  expect(there(join(f.dir, AGY_UNIFIED_SESSION_MARKER))).toBe(false);
});

test("an unreadable file at the place of codemux's copy refuses, and stays", () => {
  const f = fixture();
  put(join(f.dir, "copy.json"));
  chmodSync(join(f.dir, "copy.json"), 0);
  expect(() => withdrawLogin(f.dir, "copy.json", join(f.operator, "copy.json"), "copy", () => true)).toThrow("cannot be read");
  expect(there(join(f.dir, "copy.json"))).toBe(true);
});

test("a private copy that cannot be refreshed is removed, not left for the session", () => {
  const f = fixture();
  const source = join(f.operator, ".qwen", "oauth_creds.json"), copy = join(f.dir, ".qwen", "oauth_creds.json");
  const login = (expiry: number) => JSON.stringify({ access_token: "synthetic-access", token_type: "Bearer", refresh_token: "synthetic-refresh", expiry_date: expiry });
  put(source, login(Date.now() + 3_600_000));
  f.open("qwen", f.operator, { loginOptional: true });
  expect(there(copy)).toBe(true);
  rmSync(source);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    f.open("qwen", f.operator, { loginOptional: true });
    expect(error.mock.calls.flat().join("\n")).toContain("so the session has only the key in the environment");
  } finally { error.mockRestore(); }
  expect(there(copy)).toBe(false);
});

// Round 9: with a key in the environment the login is optional, so nothing
// about it may refuse the session.
const quiet = (run: () => void): string => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try { run(); return error.mock.calls.flat().join("\n"); } finally { error.mockRestore(); }
};

test("an optional login the operator's directory does not let codemux examine is left out", () => {
  const f = fixture();
  const own = join(f.operator, ".codex");
  put(join(own, "auth.json"));
  chmodSync(own, 0);
  closed.push(own);
  expect(quiet(() => { f.open("codex", own, { loginOptional: true }); })).toContain("codex's login was not put into");
  expect(there(join(f.dir, ".codex", "auth.json"))).toBe(false);
});

test.each(["aider", "droid"] as const)("%s: an optional login below a closed directory of the home is kept", (agent) => {
  const f = fixture();
  const name = agent === "aider" ? join(".aider", "oauth-keys.env") : join(".factory", "auth.json");
  put(join(f.operator, name));
  f.open(agent, f.operator);
  const parent = join(f.dir, dirname(name));
  chmodSync(parent, 0);
  closed.push(parent);
  expect(quiet(() => { f.open(agent, f.operator, { loginOptional: true }); })).toBe("");
  expect(statSync(join(f.dir, name)).ino).toBe(statSync(join(f.operator, name)).ino);
});

test("an optional Kimi login whose store is gone is left out, and its links are removed", () => {
  const f = fixture();
  const store = join(f.operator, ".kimi-code", "credentials");
  put(join(store, "kimi-code.json"));
  f.open("kimi", f.operator);
  expect(there(join(f.dir, ".kimi-code", "credentials"))).toBe(true);
  rmSync(store, { recursive: true });
  expect(quiet(() => { f.open("kimi", f.operator, { loginOptional: true }); })).toContain("kimi's login was not put into");
  expect(there(join(f.dir, ".kimi-code", "credentials"))).toBe(false);
  expect(there(join(f.dir, ".kimi-code", "oauth"))).toBe(false);
});

test("an optional hard-linked login the operator has signed out of does not refuse; its last name stays", () => {
  const f = fixture();
  put(join(f.operator, ".codex", "auth.json"));
  f.open("codex", join(f.operator, ".codex"));
  rmSync(join(f.operator, ".codex", "auth.json"));
  expect(quiet(() => { f.open("codex", join(f.operator, ".codex"), { loginOptional: true }); })).toContain("stays there");
  expect(there(join(f.dir, ".codex", "auth.json"))).toBe(true);
});
