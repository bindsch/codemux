import { afterEach, expect, test } from "bun:test";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AGY_FILE_TOKEN, AGY_UNIFIED_SESSION_MARKER, AGY_UNIFIED_SESSION_RECORD } from "../src/agy-auth.js";
import { LOGIN_LINK_RECORD } from "../src/home-login-withdraw.js";
import { populateAgySessionPrivateHome, verifyAgySessionPrivateHome } from "../src/session/agy-private-home.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import type { AgentId } from "../src/types.js";

// Review of 2026-12-28, round 5, edges 4: a caller-owned home used first with
// the operator's login and then with a provider override kept the login that
// the first launch linked, so the override launch could still reach it. Round
// 6: codemux took entries for its own by their target or their form alone and
// deleted them. Only what its record names is removed now.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const mac = process.platform === "darwin";
/** Where each harness's login is in the operator's home and in the caller's. */
const LOGINS: Partial<Record<AgentId, { source: string; home: string; text?: string }>> = {
  agy: { source: AGY_FILE_TOKEN, home: AGY_FILE_TOKEN },
  aider: { source: ".aider/oauth-keys.env", home: ".aider/oauth-keys.env" },
  codex: { source: "auth.json", home: ".codex/auth.json" },
  cursor: { source: mac ? ".cursor/auth.json" : ".config/cursor/auth.json", home: mac ? ".cursor/auth.json" : ".config/cursor/auth.json" },
  droid: { source: ".factory/auth.json", home: ".factory/auth.json" },
  gemini: { source: ".gemini/oauth_creds.json", home: ".gemini/oauth_creds.json" },
  kimi: { source: ".kimi-code/credentials/kimi-code.json", home: ".kimi-code/credentials/kimi-code.json" },
  opencode: { source: ".local/share/opencode/auth.json", home: ".local/share/opencode/auth.json" },
  pi: { source: ".pi/agent/auth.json", home: ".pi/agent/auth.json" },
  qwen: { source: ".qwen/oauth_creds.json", home: ".qwen/oauth_creds.json",
    text: JSON.stringify({ access_token: "synthetic-access", token_type: "Bearer", refresh_token: "synthetic-refresh", expiry_date: Date.now() + 3_600_000 }) },
  // macOS Claude keeps its login in the Keychain: nothing is copied there.
  ...(mac ? {} : { claude: { source: ".credentials.json", home: ".credentials.json",
    text: JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" } }) } }),
};
const AGENTS = Object.keys(LOGINS) as AgentId[];

function put(path: string, text = "synthetic-login"): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
}

function fixture(agent: AgentId) {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/login-withdrawn-")));
  roots.push(root);
  const operator = join(root, "operator"), cwd = join(root, "work"), dir = join(root, "caller");
  for (const path of [operator, cwd]) mkdirSync(path, { mode: 0o700 });
  const login = LOGINS[agent]!;
  const source = join(operator, login.source), linked = join(dir, login.home);
  put(source, login.text);
  const open = (override: boolean) => openCallerHarnessHome({ agent, dir, cwd, blockedPaths: [operator], sourceHome: operator,
    sourceEnv: { HOME: operator }, apiKeyAuth: override, providerOverride: override });
  return { root, operator, dir, source, linked, open };
}
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

test.each(AGENTS)("%s: an override launch removes the login an earlier launch linked, and the next one without it restores it", (agent) => {
  const f = fixture(agent);
  const text = readFileSync(f.source, "utf8");
  f.open(false);
  expect(existsSync(f.linked)).toBe(true);
  f.open(true).verify();
  expect(existsSync(f.linked)).toBe(false);
  if (agent === "kimi") for (const name of ["credentials", "oauth"]) expect(there(join(f.dir, ".kimi-code", name))).toBe(false);
  expect(existsSync(join(f.dir, LOGIN_LINK_RECORD))).toBe(false);
  // The operator's login is untouched.
  expect(readFileSync(f.source, "utf8")).toBe(text);
  f.open(false).verify();
  expect(existsSync(f.linked)).toBe(true);
});

// Review of 2026-12-28, round 2 of 2.3.5: a key in the environment removed
// the login too, although the harness may not use the key. Kimi reads one only
// where its config names it, so a signed-in home stopped working.
test.each(AGENTS)("%s: a key in the environment without an override keeps the login an earlier launch linked", (agent) => {
  const f = fixture(agent);
  f.open(false);
  openCallerHarnessHome({ agent, dir: f.dir, cwd: join(f.root, "work"), blockedPaths: [f.operator], sourceHome: f.operator,
    sourceEnv: { HOME: f.operator, OPENAI_API_KEY: "synthetic-key" }, apiKeyAuth: true, providerOverride: false }).verify();
  expect(existsSync(f.linked)).toBe(true);
  // The record is kept, so a later override launch still removes it.
  f.open(true);
  expect(existsSync(f.linked)).toBe(false);
});

test.each(AGENTS.filter((agent) => agent !== "kimi"))("%s: the caller's own login stays under an override", (agent) => {
  const f = fixture(agent);
  put(f.linked, JSON.stringify({ callers: "own" }));
  f.open(true).verify();
  expect(readFileSync(f.linked, "utf8")).toBe(JSON.stringify({ callers: "own" }));
});

test.each(AGENTS)("%s: a link of the caller's own to the operator's login refuses an override launch by its path, and stays", (agent) => {
  const f = fixture(agent);
  const place = agent === "kimi" ? dirname(f.linked) : f.linked;
  const target = agent === "kimi" ? dirname(f.source) : f.source;
  // Another spelling than codemux writes.
  const alias = join(f.root, "alias");
  symlinkSync(target, alias);
  mkdirSync(dirname(place), { recursive: true, mode: 0o700 });
  symlinkSync(alias, place);
  expect(() => f.open(true)).toThrow(`${place} leads to ${target}`);
  expect(readlinkSync(place)).toBe(alias);
});

/** Makes the home look as codemux 2.3.4 and older left it: no record. */
const forget = (dir: string): void => unlinkSync(join(dir, LOGIN_LINK_RECORD));

test.each(AGENTS)("%s: an entry like codemux's own that the record does not name refuses an override launch by its path, and stays", (agent) => {
  const f = fixture(agent);
  f.open(false);
  forget(f.dir);
  const place = agent === "kimi" ? dirname(f.linked) : f.linked;
  const before = lstatSync(place).ino;
  // A launch with the login uses the entry, and does not take it for its own.
  for (const withLogin of [false, true]) {
    if (withLogin) f.open(false).verify();
    expect(() => f.open(true)).toThrow(place);
    expect(() => f.open(true)).toThrow("It may come from an earlier codemux version. Delete it by hand");
    expect(there(place)).toBe(true);
    if (!withLogin) expect(lstatSync(place).ino).toBe(before);
  }
  // Deleted by hand, the home works in both modes again.
  rmSync(place);
  if (agent === "kimi") rmSync(join(f.dir, ".kimi-code", "oauth"));
  f.open(true);
  f.open(false);
  f.open(true);
  expect(there(place)).toBe(false);
});

test.each(AGENTS.filter((agent) => agent !== "kimi"))("%s: a recorded place that holds another file now refuses an override launch, and the file stays", (agent) => {
  const f = fixture(agent);
  f.open(false);
  // As a harness that replaces its login file by a rename does.
  put(`${f.linked}.new`, "a rotated login");
  renameSync(`${f.linked}.new`, f.linked);
  expect(() => f.open(true)).toThrow(`${f.linked} is at a place where codemux put the operator's login`);
  expect(readFileSync(f.linked, "utf8")).toBe("a rotated login");
  // The caller says that it is their own.
  forget(f.dir);
  f.open(true);
  expect(readFileSync(f.linked, "utf8")).toBe("a rotated login");
});

test("the record forgets an entry that is gone, so a later file of the caller's own there stays without a refusal", () => {
  const f = fixture("codex");
  f.open(false);
  unlinkSync(f.linked);
  f.open(true);
  expect(there(join(f.dir, LOGIN_LINK_RECORD))).toBe(false);
  put(f.linked, "the caller's");
  f.open(true);
  expect(readFileSync(f.linked, "utf8")).toBe("the caller's");
});

test("a login link is still found after the operator's login moved", () => {
  // A symlink of another KIMI_CODE_HOME, and a hard link whose source was
  // replaced by a new file.
  const kimi = fixture("kimi");
  kimi.open(false);
  const store = join(kimi.dir, ".kimi-code", "credentials");
  const other = join(kimi.root, "other");
  const elsewhere = () => openCallerHarnessHome({ agent: "kimi", dir: kimi.dir, cwd: join(kimi.root, "work"), blockedPaths: [kimi.operator],
    sourceHome: kimi.operator, sourceEnv: { HOME: kimi.operator, KIMI_CODE_HOME: other }, apiKeyAuth: true, providerOverride: true });
  elsewhere();
  expect(there(store)).toBe(false);

  const codex = fixture("codex");
  codex.open(false);
  linkSync(codex.source, join(codex.operator, "auth.json.old"));
  unlinkSync(codex.source);
  put(codex.source, "a new login");
  codex.open(true);
  expect(there(codex.linked)).toBe(false);

  // The home holds the last name of the old login: it is not deleted.
  const last = fixture("codex");
  last.open(false);
  unlinkSync(last.source);
  put(last.source, "a new login");
  expect(() => last.open(true)).toThrow(`${last.linked} is the login an earlier launch linked`);
  expect(readFileSync(last.linked, "utf8")).toBe("synthetic-login");
});

test("an entry of the caller's own at the record's place stays", () => {
  const f = fixture("codex");
  put(join(f.dir, LOGIN_LINK_RECORD), "the caller's\n");
  f.open(false);
  // Nothing could be recorded, so the link is not codemux's to remove.
  expect(() => f.open(true)).toThrow(`${f.linked} leads to ${f.source}`);
  expect(there(f.linked)).toBe(true);
  expect(readFileSync(join(f.dir, LOGIN_LINK_RECORD), "utf8")).toBe("the caller's\n");
});

test("agy's sign-in method file and its record go under an override and come back without it", () => {
  const f = fixture("agy");
  put(join(f.operator, AGY_UNIFIED_SESSION_MARKER), "");
  const marker = join(f.dir, AGY_UNIFIED_SESSION_MARKER), record = join(f.dir, AGY_UNIFIED_SESSION_RECORD);
  f.open(false);
  expect([there(marker), there(record)]).toEqual([true, true]);
  f.open(true).verify();
  expect([there(marker), there(record), there(f.linked)]).toEqual([false, false, false]);
  f.open(false).verify();
  expect([there(marker), there(record), there(f.linked)]).toEqual([true, true, true]);

  // One codemux has no record of: refused while the operator uses that
  // sign-in method, kept when the operator does not.
  rmSync(record);
  expect(() => f.open(true)).toThrow(marker);
  expect(statSync(marker).size).toBe(0);
  rmSync(join(f.operator, AGY_UNIFIED_SESSION_MARKER));
  f.open(true);
  expect(there(marker)).toBe(true);
});

test("a resumed agy session home loses the sign-in under an override and regains it without", () => {
  const f = fixture("agy");
  put(join(f.operator, AGY_UNIFIED_SESSION_MARKER), "");
  mkdirSync(f.dir, { mode: 0o700 });
  const options = { environment: { HOME: f.operator }, platform: "linux" as const };
  const places = [f.linked, join(f.dir, AGY_UNIFIED_SESSION_MARKER)];
  populateAgySessionPrivateHome(f.dir, options);
  expect(places.map(there)).toEqual([true, true]);
  verifyAgySessionPrivateHome(f.dir, { ...options, providerOverride: true });
  expect(places.map(there)).toEqual([false, false]);
  verifyAgySessionPrivateHome(f.dir, options);
  expect(places.map(there)).toEqual([true, true]);
});
