/**
 * `session --resume <id> --rebind-cwd`: the typed exception to the rule
 * that a session resumes only in the directory it was created in.
 *
 * Supported as the harness's own resume allows: claude, zai, codex,
 * copilot, aider, openhands, opencode, agy, droid, cline. Refused with
 * `session_path_bound`: cursor, gemini, qwen, pi, kimi, goose, whose own
 * resume is bound to the creation directory (src/parity/reasons-rebind.ts).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../src/config.js";
import { PARITY, agentsSupporting } from "../src/parity/index.js";
import { resolveSessionRequest } from "../src/session/cli-request.js";
import { settleResumeClaim } from "../src/session/cli-resume.js";
import { parseClineHistoryUsage } from "../src/session/cline-usage.js";
import { DROID_DRIVER_PROFILE } from "../src/session/droid-driver.js";
import { buildDroidSessionCommand } from "../src/session/droid-session.js";
import { buildSessionStarted, type SessionStartedFields } from "../src/session/protocol.js";
import { assertRebindCwd } from "../src/session/rebind-cwd.js";
import { CWD_REBIND } from "../src/session/rebind-state.js";
import { claimForResume, lookupForResume, readRegistry, recordSessionStart, sessionRegistryPath } from "../src/session/registry.js";
import { movedBlockPaths } from "../src/session/registry/resume.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { refusingCall } from "./helpers/session-cli-hermetic.js";
import { driveSession, fakeClaudeEnv, seedClaudeRecord } from "./helpers/session-cli.js";
import { runCli } from "./helpers/cli.js";
import { craftEntry, makeRoot, newRecord, probe, registryIn, seedRegistry } from "./helpers/session-registry.js";

const PATH_BOUND: AgentId[] = ["cursor", "gemini", "goose", "kimi", "pi", "qwen"];
const MOVABLE: AgentId[] = ["agy", "aider", "claude", "cline", "codex", "copilot", "droid", "opencode", "openhands", "zai"];

afterEach(() => { Object.assign(CWD_REBIND, { from: null, to: null }); });

describe("the resume guard", () => {
  test("another directory is refused without the flag, with a stable token and the flag's name", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    const moved = lookupForResume(path, "sess-1", probe({ cwd: "/somewhere/else" }));
    expect(moved.outcome).toBe("refused");
    if (moved.outcome !== "refused") return;
    expect(moved.reason).toContain("was created in /definitely/not/the/registry and cannot resume in /somewhere/else");
    expect(moved.reason).toContain("(session_cwd_mismatch)");
    expect(moved.reason).toContain("pass --rebind-cwd");
  });

  test("a false flag is no flag", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    expect(lookupForResume(path, "sess-1", probe({ cwd: "/somewhere/else", rebindCwd: false })).outcome).toBe("refused");
  });

  test("the flag passes the lookup and the claim, and the entry still names the creation directory", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    const rebound = probe({ cwd: "/somewhere/else", rebindCwd: true });
    const lookup = lookupForResume(path, "sess-1", rebound);
    expect(lookup.outcome).toBe("ok");
    const claim = claimForResume(path, "sess-1", rebound);
    expect(claim.outcome).toBe("ok");
    if (claim.outcome === "ok") expect(claim.entry.cwd).toBe("/definitely/not/the/registry");
  });

  test("the flag lifts the directory rule only: every other rule still refuses", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: true, autonomy: "read-only" })]);
    const moved = { cwd: "/somewhere/else", rebindCwd: true, sandboxed: true, sandboxNoNet: true, autonomy: "read-only" } as const;
    expect(lookupForResume(path, "sess-1", probe(moved)).outcome).toBe("ok");
    const cases: [Parameters<typeof probe>[0], string][] = [
      [{ ...moved, sandboxNoNet: false }, "--sandbox-no-net"],
      [{ ...moved, sandboxed: false }, "cannot resume unsandboxed"],
      [{ ...moved, passEnv: ["GITHUB_TOKEN"] }, "--pass-env GITHUB_TOKEN"],
      [{ ...moved, playwrightMcp: true }, "--enable-playwright-mcp"],
      [{ ...moved, autonomy: "high" }, "cannot resume above it"],
      [{ ...moved, harnessHome: "/elsewhere/.claude" }, "harness home"],
      [{ ...moved, providerBaseUrl: "http://127.0.0.1:9/v1" }, "cannot resume against"],
    ];
    for (const [overrides, text] of cases) {
      const verdict = lookupForResume(path, "sess-1", probe(overrides));
      expect(verdict.outcome, text).toBe("refused");
      if (verdict.outcome === "refused") expect(verdict.reason).toContain(text);
    }
  });

  test("a block inside the recorded directory must be named there and under the new one", () => {
    const path = registryIn(makeRoot());
    const recorded = ["/etc/secret", "/w/old/.env", "/w/older/key"];
    const entry = craftEntry({ cwd: "/w/old", sandboxed: true, sandbox_block: recorded });
    seedRegistry(path, [entry]);
    const moved = { cwd: "/w/new", rebindCwd: true, sandboxed: true };
    // The old paths alone block nothing in the moved tree.
    const stale = lookupForResume(path, "sess-1", probe({ ...moved, sandboxBlock: recorded }));
    expect(stale.outcome).toBe("refused");
    if (stale.outcome === "refused") expect(stale.reason).toContain("--sandbox-block /w/new/.env");
    // The new path alone drops a recorded block: the old tree may still exist.
    const dropped = lookupForResume(path, "sess-1", probe({ ...moved, sandboxBlock: ["/etc/secret", "/w/new/.env", "/w/older/key"] }));
    expect(dropped.outcome).toBe("refused");
    if (dropped.outcome === "refused") expect(dropped.reason).toContain("--sandbox-block /w/old/.env");
    const both = [...recorded, "/w/new/.env"].sort();
    expect(lookupForResume(path, "sess-1", probe({ ...moved, sandboxBlock: both })).outcome).toBe("ok");
    // A sibling whose name only starts like the directory is not inside it.
    expect(movedBlockPaths(entry, { cwd: "/w/new", rebindCwd: true })).toEqual(both);
    expect(movedBlockPaths(entry, { cwd: "/w/new" })).toEqual(recorded);
    expect(movedBlockPaths({ cwd: "/w/old", sandbox_block: ["/w/old"] }, { cwd: "/w/new", rebindCwd: true })).toEqual(["/w/new", "/w/old"]);
  });

  test.each([
    ["to a child directory", "/repo", "/repo/pkg", "/repo/.env", ["/repo/.env", "/repo/pkg/.env"]],
    ["to the parent directory", "/repo/pkg", "/repo", "/repo/pkg/secret", ["/repo/pkg/secret", "/repo/secret"]],
    ["from the root", "/", "/new", "/secret", ["/new/secret", "/secret"]],
    ["to the root", "/old", "/", "/old/secret", ["/old/secret", "/secret"]],
  ])("a move %s keeps the recorded block and adds the moved one", (_label, from, to, blocked, expected) => {
    expect(movedBlockPaths({ cwd: from, sandbox_block: [blocked] }, { cwd: to, rebindCwd: true })).toEqual(expected);
  });

  test("the claim records the move and both sets of blocks under the lock, and returns the entry as judged", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ cwd: "/w/old", sandboxed: true, sandbox_block: ["/w/old/.env"] })]);
    const rebound = probe({ cwd: "/w/new", rebindCwd: true, sandboxed: true, sandboxBlock: ["/w/extra", "/w/new/.env", "/w/old/.env"] });
    const claim = claimForResume(path, "sess-1", rebound);
    expect(claim.outcome).toBe("ok");
    if (claim.outcome === "ok") expect(claim.entry.cwd).toBe("/w/old");
    const read = readRegistry(path);
    expect(read.outcome).toBe("ok");
    if (read.outcome !== "ok") return;
    // No start record has been written: the claim alone moved the record.
    expect(read.file.sessions[0]?.cwd).toBe("/w/new");
    expect(read.file.sessions[0]?.sandbox_block).toEqual(["/w/extra", "/w/new/.env", "/w/old/.env"]);
  });

  test("a claim without a move leaves the directory and the blocks as recorded", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_block: ["/w/a"] })]);
    expect(claimForResume(path, "sess-1", probe({ sandboxed: true, sandboxBlock: ["/w/a", "/w/b"], rebindCwd: true })).outcome).toBe("ok");
    const read = readRegistry(path);
    if (read.outcome === "ok") expect(read.file.sessions[0]?.sandbox_block).toEqual(["/w/a"]);
  });

  test("a registry inside the recorded directory is still untrusted", () => {
    const root = makeRoot();
    const path = registryIn(root);
    seedRegistry(path, [craftEntry({ cwd: root })]);
    const verdict = lookupForResume(path, "sess-1", probe({ cwd: "/somewhere/else", rebindCwd: true }));
    expect(verdict.outcome).toBe("untrusted");
  });

  test("the start record of the rebound resume stores the new directory", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    expect(claimForResume(path, "sess-1", probe({ cwd: "/somewhere/else", rebindCwd: true })).outcome).toBe("ok");
    expect(recordSessionStart(path, newRecord({ id: "sess-1", cwd: "/somewhere/else" })).ok).toBe(true);
    const read = readRegistry(path);
    expect(read.outcome).toBe("ok");
    if (read.outcome !== "ok") return;
    expect(read.file.sessions).toHaveLength(1);
    expect(read.file.sessions[0]?.cwd).toBe("/somewhere/else");
    // The moved session now resumes in the new directory without the flag,
    // and needs the flag again to go back.
    seedRegistry(path, [{ ...read.file.sessions[0]!, owner_pid: 999_999, ended: "2026-12-03T00:00:00.000Z" }]);
    expect(lookupForResume(path, "sess-1", probe({ cwd: "/somewhere/else" })).outcome).toBe("ok");
    expect(lookupForResume(path, "sess-1", probe()).outcome).toBe("refused");
  });
});

describe("the move is read from the locked claim", () => {
  test("a claim on a moved entry notes the recorded directory; an unmoved one notes nothing", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    const rebound = probe({ cwd: "/somewhere/else", rebindCwd: true });
    settleResumeClaim("sess-1", path, claimForResume(path, "sess-1", rebound), rebound.cwd);
    expect(CWD_REBIND).toEqual({ from: "/definitely/not/the/registry", to: "/somewhere/else" });
    Object.assign(CWD_REBIND, { from: null, to: null });
    seedRegistry(path, [craftEntry()]);
    settleResumeClaim("sess-1", path, claimForResume(path, "sess-1", probe()), probe().cwd);
    expect(CWD_REBIND).toEqual({ from: null, to: null });
  });

  test("a refused claim exits and notes nothing", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry()]);
    const moved = probe({ cwd: "/somewhere/else" });
    const refused = refusingCall(() => settleResumeClaim("sess-1", path, claimForResume(path, "sess-1", moved), moved.cwd));
    expect(refused.code).toBe(78);
    expect(CWD_REBIND.from).toBeNull();
  });
});

describe("session_started", () => {
  const fields: SessionStartedFields & Record<string, unknown> = {
    agent: "claude", model: null, model_served: null, model_served_source: null, model_alias: null,
    autonomy: "low", cwd: "/new", sandboxed: true, sandbox_trust: "standard",
    capabilities: {} as SessionStartedFields["capabilities"], protocol: "codemux-live-session/1", private_home: null,
  };

  test("carries cwd_rebound_from: null on a session that was not moved", () => {
    const event = JSON.parse(buildSessionStarted(1, "sess-1", null, fields));
    expect(Object.hasOwn(event, "cwd_rebound_from")).toBe(true);
    expect(event.cwd_rebound_from).toBeNull();
  });

  test("names the creation directory on a moved session", () => {
    Object.assign(CWD_REBIND, { from: "/old", to: "/new" });
    const event = JSON.parse(buildSessionStarted(1, "sess-1", null, fields));
    expect(event.cwd).toBe("/new");
    expect(event.cwd_rebound_from).toBe("/old");
  });
});

describe("per harness", () => {
  test("the declared sets are the ones this file names", () => {
    expect(agentsSupporting("session.rebind-cwd").sort()).toEqual([...MOVABLE].sort());
    expect([...MOVABLE, ...PATH_BOUND].sort()).toEqual([...AGENT_IDS].sort());
  });

  test.each(PATH_BOUND)("%s is refused with session_path_bound and its own reason, before anything starts", (agent) => {
    const state = PARITY[agent]["session.rebind-cwd"];
    expect(state.state).toBe("harness-limitation");
    const refused = refusingCall(() => assertRebindCwd(agent, { resume: "any", rebindCwd: true }));
    expect(refused.code).toBe(64);
    expect(refused.message).toContain(`--rebind-cwd cannot move a ${agent} session (session_path_bound): `);
    if (state.state === "harness-limitation") expect(refused.message).toContain(state.reason);
    // The same refusal through the session request, whatever else is typed.
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "codemux-rebind-bound-")));
    try {
      const request = refusingCall(() => resolveSessionRequest(
        { agent, sandbox: true, auto: "high", cwd, resume: "any", rebindCwd: true }, getDefaultConfig()));
      expect(request.code).toBe(64);
      expect(request.message).toContain("(session_path_bound)");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test.each(MOVABLE)("%s accepts the flag with --resume and refuses it alone", (agent) => {
    expect(refusingCall(() => assertRebindCwd(agent, { resume: "any", rebindCwd: true })).code).toBeNull();
    const alone = refusingCall(() => assertRebindCwd(agent, { rebindCwd: true }));
    expect(alone.code).toBe(64);
    expect(alone.message).toContain("--rebind-cwd requires --resume");
  });

  test("the flag is refused with --experiment-project-settings", () => {
    const refused = refusingCall(() => assertRebindCwd("claude", { resume: "any", rebindCwd: true, experimentProjectSettings: true }));
    expect(refused.code).toBe(64);
    expect(refused.message).toContain("--rebind-cwd cannot be combined with --experiment-project-settings");
    expect(refusingCall(() => assertRebindCwd("claude", { resume: "any", experimentProjectSettings: true })).code).toBeNull();
  });

  test("droid's resumed --print-sandbox preview names the directory as a real turn does", () => {
    const prep = readFileSync(join(import.meta.dir, "..", "src", "session", "cli-spawn-prep.ts"), "utf8");
    expect(prep).toContain("hermeticHome: privateDir, autonomy, model, effort, cwd: workdir,");
  });

  test("no flag, no check", () => {
    for (const agent of AGENT_IDS) expect(refusingCall(() => assertRebindCwd(agent, {})).code).toBeNull();
  });

  test("droid names the session directory on every resumed turn, never on a fresh one", () => {
    expect(buildDroidSessionCommand({ resumeCwd: "/new" })).not.toContain("--cwd");
    expect(buildDroidSessionCommand({ resumeSessionId: "s-1" })).not.toContain("--cwd");
    const argv = buildDroidSessionCommand({ resumeSessionId: "s-1", resumeCwd: "/new" });
    expect(argv.slice(-4)).toEqual(["-s", "s-1", "--cwd", "/new"]);
    // Not tied to the process that typed --rebind-cwd: a later resume in
    // the new directory, which needs no flag, names it as well.
    const turn = DROID_DRIVER_PROFILE.buildTurnCommand({
      text: "x", sessionId: "s-1", firstTurn: false, hermeticHome: null, autonomy: "high", cwd: "/new",
    });
    expect(turn.slice(-2)).toEqual(["--cwd", "/new"]);
  });

  test("cline usage: the moving resume reads the creation directory's row; no other directory is accepted", () => {
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, totalCost: 0 };
    const rows = (cwd: string) => JSON.stringify([{ sessionId: "s-1", cwd, metadata: { aggregateUsage: usage } }]);
    // A Cline id is not globally unique: a row from another directory may
    // be another session, so it is unknown usage, never that row's.
    expect(parseClineHistoryUsage(rows("/old"), "s-1", "/new")).toBeNull();
    Object.assign(CWD_REBIND, { from: "/old", to: "/new" });
    expect(parseClineHistoryUsage(rows("/old"), "s-1", "/new")).not.toBeNull();
    expect(parseClineHistoryUsage(rows("/new"), "s-1", "/new")).not.toBeNull();
    expect(parseClineHistoryUsage(rows("/third"), "s-1", "/new")).toBeNull();
  });

  test("every session_started emitter carries cwd_rebound_from", () => {
    const dir = join(import.meta.dir, "..", "src", "session");
    const emitters: string[] = [];
    for (const name of new Bun.Glob("**/*.ts").scanSync(dir)) {
      const text = readFileSync(join(dir, name), "utf8");
      for (const match of text.matchAll(/buildEvent\([^;]*?"session_started"[\s\S]*?\n {6}\);|buildEvent\([^;\n]*"session_started"[^;\n]*;/g)) {
        emitters.push(name);
        expect(match[0], name).toContain("cwd_rebound_from: CWD_REBIND.from");
      }
    }
    expect(emitters.sort()).toEqual(["protocol.ts", "turn-driver-record.ts"]);
  });
});

describe("codemux session, end to end with a fake claude", () => {
  const ID = "11111111-2222-3333-4444-555555555555";

  test("a moved session resumes in the new directory, reports the move, and records it", async () => {
    const fake = fakeClaudeEnv();
    const home = realpathSync(mkdtempSync(join(tmpdir(), "codemux-rebind-home-")));
    const work = realpathSync(mkdtempSync(join(tmpdir(), "codemux-rebind-work-")));
    const created = join(work, "A");
    const moved = join(work, "B");
    mkdirSync(moved);
    try {
      // The creation directory no longer exists: the workspace was moved.
      seedClaudeRecord(home, created, ID, "high");
      const env = { ...fake.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), FAKE_STATE_DIR: fake.stateDir, FAKE_CWD: moved };
      const base = ["session", "-a", "claude", "--no-sandbox", "--auto", "high", "--cwd", moved, "--resume", ID];

      const refused = await runCli(base, env);
      expect(refused.exitCode).toBe(78);
      expect(refused.stderr).toContain("(session_cwd_mismatch)");

      const session = await driveSession(
        [...base, "--rebind-cwd", "--shutdown-grace", "2", "--pass-env", "FAKE_STATE_DIR,FAKE_CWD"], env);
      try {
        session.send({ type: "user", text: "scenario:basic hello" });
        const started = await session.waitFor("session_started", (event) => event.type === "session_started");
        expect(started.session_id).toBe(ID);
        expect(started.cwd).toBe(moved);
        expect(started.cwd_rebound_from).toBe(created);
        await session.waitFor("turn_completed", (event) => event.type === "turn_completed");
        session.send({ type: "shutdown" });
        const [exitCode] = await session.exit;
        expect(exitCode).toBe(0);
      } finally {
        await session.proc.kill();
      }
      const registry = readRegistry(sessionRegistryPath(home));
      expect(registry.outcome).toBe("ok");
      if (registry.outcome === "ok") expect(registry.file.sessions.find((entry) => entry.id === ID)?.cwd).toBe(moved);

      // The next resume in the new directory needs no flag and reports no move.
      const again = await driveSession([...base, "--shutdown-grace", "2", "--pass-env", "FAKE_STATE_DIR,FAKE_CWD"], env);
      try {
        again.send({ type: "user", text: "scenario:basic hello" });
        const started = await again.waitFor("session_started", (event) => event.type === "session_started");
        expect(started.cwd_rebound_from).toBeNull();
        again.send({ type: "shutdown" });
        await again.exit;
      } finally {
        await again.proc.kill();
      }
    } finally {
      fake.cleanup();
      rmSync(home, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  test("the flag without --resume is a usage error", async () => {
    const refused = await runCli(["session", "-a", "claude", "--rebind-cwd"]);
    expect(refused.exitCode).toBe(64);
    expect(refused.stderr).toContain("--rebind-cwd requires --resume");
  }, 120_000);
});
