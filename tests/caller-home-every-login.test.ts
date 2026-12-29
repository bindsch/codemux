// Review of 2026-12-28: a caller-owned home is not bound to one agent. An
// override session of one agent withdrew only that agent's own login, so a
// login that a session of another agent had linked there stayed readable.
import { afterEach, expect, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGY_FILE_TOKEN } from "../src/agy-auth.js";
import { LOGIN_LINK_RECORD } from "../src/home-login-withdraw.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const mac = process.platform === "darwin";
/** Each login, relative to the operator's home, and its place in the caller's. */
const LOGINS: Partial<Record<AgentId, { source: string; place: string; text?: string }>> = {
  agy: { source: AGY_FILE_TOKEN, place: AGY_FILE_TOKEN },
  aider: { source: ".aider/oauth-keys.env", place: ".aider/oauth-keys.env" },
  codex: { source: ".codex/auth.json", place: ".codex/auth.json" },
  cursor: { source: mac ? ".cursor/auth.json" : ".config/cursor/auth.json", place: mac ? ".cursor/auth.json" : ".config/cursor/auth.json" },
  gemini: { source: ".gemini/oauth_creds.json", place: ".gemini/oauth_creds.json" },
  droid: { source: ".factory/auth.json", place: ".factory/auth.json" },
  kimi: { source: ".kimi-code/credentials/kimi-code.json", place: ".kimi-code/credentials" },
  opencode: { source: ".local/share/opencode/auth.json", place: ".local/share/opencode/auth.json" },
  pi: { source: ".pi/agent/auth.json", place: ".pi/agent/auth.json" },
  qwen: { source: ".qwen/oauth_creds.json", place: ".qwen/oauth_creds.json",
    text: JSON.stringify({ access_token: "synthetic-access", token_type: "Bearer", refresh_token: "synthetic-refresh", expiry_date: Date.now() + 3_600_000 }) },
  ...(mac ? {} : { claude: { source: ".claude/.credentials.json", place: ".credentials.json",
    text: JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" } }) } }),
};
const AGENTS = Object.keys(LOGINS) as AgentId[];
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
function put(path: string, text = "synthetic-login"): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/every-login-")));
  roots.push(root);
  const operator = join(root, "operator"), cwd = join(root, "work"), dir = join(root, "caller");
  for (const path of [operator, cwd]) mkdirSync(path, { mode: 0o700 });
  for (const { source, text } of Object.values(LOGINS)) put(join(operator, source), text);
  const sourceHome = (agent: AgentId) => agent === "codex" ? join(operator, ".codex")
    : agent === "claude" || agent === "zai" ? join(operator, ".claude") : operator;
  const open = (agent: AgentId, override: boolean) => openCallerHarnessHome({ agent, dir, cwd, blockedPaths: [operator],
    sourceHome: sourceHome(agent), sourceEnv: { HOME: operator }, apiKeyAuth: override, providerOverride: override });
  const left = () => AGENTS.filter((agent) => there(join(dir, LOGINS[agent]!.place)));
  return { root, operator, dir, open, left };
}

test("an OpenCode override session withdraws the Codex login that a Codex session linked", () => {
  const f = fixture();
  f.open("codex", false);
  expect(f.left()).toEqual(["codex"]);
  f.open("opencode", true).verify();
  expect(f.left()).toEqual([]);
  expect(readFileSync(join(f.operator, ".codex/auth.json"), "utf8")).toBe("synthetic-login");
  f.open("codex", false);
  expect(f.left()).toEqual(["codex"]);
});

// agy always uses the operator's sign-in, also beside an override.
test.each(AGENT_IDS.filter((agent) => agent !== "agy"))("%s: a session without the operator's login leaves no agent's login in the home", (agent) => {
  const f = fixture();
  for (const other of AGENTS) f.open(other, false);
  expect(f.left()).toEqual(AGENTS);
  // Z.AI authenticates with its own key: it needs no override to be without the login.
  f.open(agent, agent !== "zai").verify();
  expect(f.left()).toEqual([]);
  for (const name of [LOGIN_LINK_RECORD, ".kimi-code/oauth"]) {
    expect([name, there(join(f.dir, name))]).toEqual([name, false]);
  }
});

test("a session on another agent's login leaves the first agent's login in place", () => {
  // The first agent may still run in this home. Without its link it would
  // write a refreshed login into the home, and the operator's would be dead.
  const f = fixture();
  f.open("codex", false);
  f.open("droid", false).verify();
  expect(f.left().sort()).toEqual(["codex", "droid"]);
});

test.each(AGENTS)("an unrecorded entry that leads to the %s login refuses another agent's override session, and stays", (agent) => {
  const f = fixture();
  f.open(agent, false);
  // As a codemux version without a record left it.
  rmSync(join(f.dir, LOGIN_LINK_RECORD));
  const place = join(f.dir, LOGINS[agent]!.place);
  expect(() => f.open(agent === "opencode" ? "codex" : "opencode", true)).toThrow(place);
  expect(there(place)).toBe(true);
});

test("the caller's own logins of other agents stay under an override", () => {
  const f = fixture();
  const own = AGENTS.filter((agent) => agent !== "kimi");
  for (const agent of own) put(join(f.dir, LOGINS[agent]!.place), JSON.stringify({ callers: agent }));
  f.open("goose", true).verify();
  for (const agent of own) expect(readFileSync(join(f.dir, LOGINS[agent]!.place), "utf8")).toBe(JSON.stringify({ callers: agent }));
});

test.each(["opencode", "codex"] as const)("%s: an unrecorded Codex login is refused, whichever of its two homes it leads to (review 2026-12-29)", (agent) => {
  for (const leadsTo of ["standard", "redirected"] as const) {
    const f = fixture();
    const place = join(f.dir, LOGINS.codex!.place);
    const standard = join(f.operator, ".codex"), redirected = join(f.root, "other-codex");
    put(join(redirected, "auth.json"));
    mkdirSync(f.dir, { mode: 0o700 });
    mkdirSync(dirname(place), { recursive: true, mode: 0o700 });
    // A home from an older version: the link has no record.
    linkSync(join(leadsTo === "standard" ? standard : redirected, "auth.json"), place);
    // This launch does not pass CODEX_HOME through, so its own source is the standard home.
    expect(() => openCallerHarnessHome({ agent, dir: f.dir, cwd: join(f.root, "work"), blockedPaths: [f.operator],
      sourceHome: agent === "codex" ? standard : f.operator, sourceEnv: { HOME: f.operator, CODEX_HOME: redirected },
      apiKeyAuth: true, providerOverride: true })).toThrow(place);
  }
});
