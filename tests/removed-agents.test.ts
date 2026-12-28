/** The agents codemux no longer supports (src/removed-agents.ts): every
 * command and the configuration answer one with its removal and its
 * replacement, and what an earlier version stored for it stays readable.
 * No harness is run. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { loadConfig } from "../src/config.js";
import { LOGIN_LINK_RECORD, recordLogin } from "../src/home-login-withdraw.js";
import { isRemovedAgent, REMOVED_AGENTS, removedAgentLogins, removedAgentMessage, unknownAgentMessage } from "../src/removed-agents.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import { claimForResume, readRegistry } from "../src/session/registry.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { callsWith, iso, MINUTE, record } from "./helpers/calls-records.js";
import { runCli } from "./helpers/cli.js";
import { claudeRecord, runSessionCommand, seedRegistry } from "./helpers/session-command.js";
import { craftEntry, probe } from "./helpers/session-registry.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-removed-")));
  roots.push(root);
  return root;
}
const MESSAGE = removedAgentMessage("gemini")!;

describe("the table", () => {
  test("a removed agent is no agent, and its replacement is one", () => {
    for (const { id, replacement } of REMOVED_AGENTS) {
      expect(AGENT_IDS as readonly string[]).not.toContain(id);
      expect(AGENT_IDS).toContain(replacement);
      expect(isRemovedAgent(id)).toBe(true);
      expect(unknownAgentMessage(id)).toBe(removedAgentMessage(id)!);
    }
    expect(isRemovedAgent("claude")).toBe(false);
    expect(removedAgentMessage("claude")).toBeNull();
    expect(unknownAgentMessage("nope")).toStartWith("Unknown agent 'nope'\nAvailable agents: agy, ");
  });

  test("the message states the version, the reason and the replacement", () => {
    expect(MESSAGE).toBe("agent 'gemini' was removed in codemux 3.0.0 because the vendor ended the Gemini CLI for free, Pro and Ultra accounts on 2026-06-18; use 'agy' (Antigravity CLI) instead");
  });

  test("a login place follows the variable that moves the operator's own directory", () => {
    expect(removedAgentLogins("/h", {}, "/w")[0]).toEqual({ relative: ".gemini/oauth_creds.json", source: "/h/.gemini/oauth_creds.json" });
    expect(removedAgentLogins("/h", { GEMINI_CLI_HOME: "/g" }, "/w").map((login) => login.source)).toEqual(["/g/.gemini/oauth_creds.json", "/g/.gemini/google_accounts.json"]);
    // Review of the removal: a relative value counted from codemux's own directory, not from --cwd.
    expect(removedAgentLogins("/h", { GEMINI_CLI_HOME: "rel" }, "/w")[0]!.source).toBe("/w/rel/.gemini/oauth_creds.json");
  });
});

describe("the commands", () => {
  test.each([
    ["run", ["run", "-a", "gemini", "-p", "x"]],
    ["tui", ["tui", "-a", "gemini"]],
    ["session", ["session", "-a", "gemini"]],
    ["check", ["check", "-a", "gemini"]],
    ["check --session", ["check", "-a", "gemini", "--hermetic", "--session"]],
    ["doctor --only", ["doctor", "--only", "gemini"]],
    ["doctor --skip", ["doctor", "--skip", "claude,gemini"]],
    ["usage", ["usage", "-a", "gemini"]],
    ["verify", ["verify", "-a", "gemini"]],
  ] as const)("%s refuses with the removal and exits 64", async (_name, args) => {
    const { exitCode, stderr, stdout } = await runCli([...args]);
    expect(stderr.replace(/\s+/g, " ")).toContain(MESSAGE);
    expect(stderr).not.toContain("Available agents");
    expect(exitCode).toBe(64);
    expect(stdout).toBe("");
  });

  test("calls lists the records an earlier version wrote, with and without the filter", async () => {
    const lines = [
      record({ ts: iso(20 * MINUTE), agent: "gemini", input: 100, output: 5, total: 105 }),
      record({ ts: iso(10 * MINUTE), agent: "claude", input: 1, output: 1, total: 2 }),
    ];
    const all = await callsWith(lines, []);
    expect(all.exitCode).toBe(0);
    expect(all.stdout).toContain("gemini");
    const filtered = await callsWith(lines, ["-a", "gemini"]);
    expect(filtered.exitCode).toBe(0);
    expect(filtered.stdout).toContain("105");
    expect(filtered.stdout).not.toContain("claude");
    const summed = await callsWith(lines, ["-a", "gemini", "--sum"]);
    expect(summed.exitCode).toBe(0);
    expect(summed.stdout).toContain("105");
    const json = await callsWith(lines, ["-a", "gemini", "--json"]);
    expect(json.stdout).toContain('"gemini"');
  });
});

describe("the configuration", () => {
  function load(content: string) {
    const path = join(scratch(), "config.yaml");
    writeFileSync(path, content);
    const lines: string[] = [];
    const error = spyOn(console, "error").mockImplementation((...values: unknown[]) => { lines.push(values.map(String).join(" ")); });
    try { return { path, lines, config: loadConfig(path), again: () => loadConfig(path) && lines.length }; }
    finally { error.mockRestore(); }
  }

  test("a removed defaultAgent is a configuration error with the removal", () => {
    expect(() => load("defaultAgent: gemini\n")).toThrow(`defaultAgent: ${MESSAGE}`);
    expect(() => load("defaultAgent: nope\n")).toThrow("invalid defaultAgent 'nope'");
  });

  test("a leftover key in a map is ignored with one warning, and the other entries hold", () => {
    const { path, lines, config } = load([
      "defaultAgent: codex",
      "models:",
      "  fast: { gemini: gemini-3.6-flash, codex: gpt-5.2 }",
      "  old: { gemini: gemini-2.5-pro }",
      "quota:",
      "  timeoutSeconds: { default: 60, gemini: 90, claude: 30 }",
      "  spendsFrom: { gemini: codex, droid: gemini, opencode: claude }",
      "",
    ].join("\n"));
    expect(lines).toEqual([`Warning: ${path}: ignored models.fast.gemini, models.old.gemini, quota.timeoutSeconds.gemini, ` +
      `quota.spendsFrom.gemini: ${MESSAGE}`]);
    expect(config.defaultAgent).toBe("codex");
    expect(config.models.fast).toEqual({ codex: "gpt-5.2" });
    expect(config.quota).toMatchObject({ timeoutSeconds: { default: 60, claude: 30 }, spendsFrom: { droid: "gemini", opencode: "claude" } });
    // Review of the removal: `droid: gemini` names a usagemux client, the Google account, not the removed agent.
  });

  test("the warning is printed once per process, and an unknown agent stays an error", () => {
    const path = join(scratch(), "config.yaml");
    writeFileSync(path, "models:\n  fast: { gemini: x }\n");
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      loadConfig(path); loadConfig(path);
      expect(error).toHaveBeenCalledTimes(1);
    } finally { error.mockRestore(); }
    expect(() => load("models:\n  fast: { nope: x }\n")).toThrow("references unknown agent 'nope'");
  });

  test("a run of another agent works beside a leftover key; the command names the removal for a removed default", async () => {
    const home = scratch();
    const path = join(home, "codemux", "config.yaml");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "models:\n  fast: { gemini: x }\n");
    const listed = await runCli(["list"], { XDG_CONFIG_HOME: home });
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toContain("ignored models.fast.gemini");
    writeFileSync(path, "defaultAgent: gemini\n");
    const refused = await runCli(["run", "-p", "x"], { XDG_CONFIG_HOME: home });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain(MESSAGE);
  });
});

describe("a session of an earlier version", () => {
  const ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

  test("its registry record is read, and claiming it for a resume names the removal", async () => {
    const path = join(scratch(), "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ id: ID, agent: "gemini" }), craftEntry({ id: "other" })] as never);
    const read = readRegistry(path);
    expect(read.outcome === "ok" && read.file.sessions.map((entry) => entry.agent)).toEqual(["gemini", "claude"]);
    const claimed = await claimForResume(path, ID, probe());
    expect(claimed).toMatchObject({ outcome: "refused", reason: MESSAGE });
    // The record stays, and the other session is not affected.
    expect(readFileSync(path, "utf8")).toContain('"gemini"');
    expect((await claimForResume(path, "other", probe())).outcome).not.toBe("refused");
  });

  test("session --resume refuses with the removal, under the flag of another agent too", async () => {
    const root = scratch();
    const registryFile = seedRegistry(join(root, "reg", "live-sessions.json"), [claudeRecord(ID, root, { agent: "gemini" })]);
    const outcome = await runSessionCommand(["-a", "claude", "--resume", ID, "--cwd", root, "--no-sandbox", "--auto", "high"],
      { claude: `if [ "$1" = "--version" ]; then printf '2.1.300 (Claude Code)\\n'; exit 0; fi; exit 9` }, { registryFile });
    expect(outcome.stderr).toContain(`cannot resume ${ID}: ${MESSAGE}`);
    expect(outcome.exitCalls[0]).toBe(78);
  });
});

// A home that a Gemini session of an earlier version ran in holds a link to
// the operator's Gemini login. A launch with a provider override must not
// leave it in reach, whichever agent the home is used with now.
describe("a removed agent's login in a caller-owned home", () => {
  const PLACE = ".gemini/oauth_creds.json";
  function home(agent: AgentId) {
    const root = scratch();
    const operator = join(root, "operator"), cwd = join(root, "work"), dir = join(root, "caller");
    const source = join(operator, PLACE), linked = join(dir, PLACE);
    for (const path of [cwd, dir, dirname(source), dirname(linked)]) mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(source, "synthetic-login", { mode: 0o600 });
    const open = () => openCallerHarnessHome({ agent, dir, cwd, blockedPaths: [operator], sourceHome: operator,
      sourceEnv: { HOME: operator }, apiKeyAuth: true, providerOverride: true });
    return { dir, source, linked, open };
  }

  test.each(["agy", "qwen", "pi"] as const)("%s: one that codemux recorded is taken out by an override launch, and the operator's file stays", (agent) => {
    const f = home(agent);
    recordLogin(f.dir, PLACE, () => linkSync(f.source, f.linked));
    expect(existsSync(join(f.dir, LOGIN_LINK_RECORD))).toBe(true);
    f.open().verify();
    expect(existsSync(f.linked)).toBe(false);
    expect(existsSync(join(f.dir, LOGIN_LINK_RECORD))).toBe(false);
    expect(readFileSync(f.source, "utf8")).toBe("synthetic-login");
  });

  test("one without a record refuses the override launch by its path, and stays", () => {
    for (const link of [linkSync, symlinkSync]) {
      const f = home("agy");
      link(f.source, f.linked);
      expect(f.open).toThrow(f.linked);
      expect(existsSync(f.linked)).toBe(true);
    }
  });

  test("the caller's own file there stays", () => {
    const f = home("agy");
    writeFileSync(f.linked, "the caller's");
    f.open().verify();
    expect(readFileSync(f.linked, "utf8")).toBe("the caller's");
  });
});

test("no adapter is built for a removed agent", () => {
  expect(() => getAdapter("gemini" as AgentId)).toThrow();
});
