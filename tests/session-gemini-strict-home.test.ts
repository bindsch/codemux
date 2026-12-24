/** A strict session that is not hermetic, through the real `codemux
 * session` command over the scenario fakes
 * (tests/helpers/session-turn-launch.ts). No harness or provider is used.
 *
 * Review round 11 (contracts, major): `codemux session -a gemini
 * --sandbox-strict` with no other option started Gemini on the operator's
 * `.gemini` directory, which a strict sandbox does not grant, so its turns
 * had no settings and no login. docs/isolation.md says every strict Gemini
 * launch runs from a private home that is granted by its own path. The
 * session now keeps one such home for its whole life
 * (src/session/gemini-strict-home.ts). The last test runs the same flag
 * on every turn-per-process session agent. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionKeyedHomePath } from "../src/session/private-home-key.js";
import { stateRoot, turnLaunchFixture, TURN_LAUNCH_AGENTS } from "./helpers/session-turn-launch.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

/** The `--allow` values of the last recorded scode invocation. */
function lastAllows(path: string): string[] {
  const argv = readFileSync(path, "utf8").split("BEGIN\n").at(-1)!.split("\n");
  return argv.flatMap((value, index) => value === "--allow" ? [argv[index + 1]!] : []);
}
const covered = (allows: string[], path: string): boolean => allows.some((allow) => path === allow || path.startsWith(`${allow}/`));

test("gemini: a strict session and its resume run from one granted home with the operator's settings and no refresh token", async () => {
  const s = turnLaunchFixture("gemini");
  try {
    const brand = stateRoot(s.home, "gemini");
    writeFileSync(join(brand, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } }, general: { vimMode: true } }));
    writeFileSync(join(brand, "oauth_creds.json"), JSON.stringify({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", expiry_date: Date.now() + 3_600_000 }));
    const first = await s.run(["--sandbox-strict"]);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.events.find((event) => event.type === "turn_completed")!.finish).toBe("end");
    const id = first.events.find((event) => event.type === "session_started")!.session_id as string;
    // The turn's process was pointed at a home of its own, not the operator's directory.
    const turnHome = s.observations().at(-1)!.geminiHome!;
    expect(turnHome.startsWith(`${s.parent}/`)).toBe(true);
    expect(lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!)).toContain(turnHome);
    // The home stays for the session, under the session's id.
    const home = sessionKeyedHomePath(s.parent, id);
    expect(existsSync(home)).toBe(true);
    expect(s.record().harness_home).toBe(home);
    expect(s.record().hermetic).toBe(false);
    const settings = JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"));
    expect(settings.security.auth.selectedType).toBe("oauth-personal");
    expect(settings.general.vimMode).toBe(true);
    // Session cleanup is off in the settings codemux owns (gemini-store-guard.ts).
    expect(settings.general.sessionRetention.enabled).toBe(false);
    const login = JSON.parse(readFileSync(join(home, ".gemini", "oauth_creds.json"), "utf8"));
    expect(login.access_token).toBe("synthetic-access");
    expect(login.refresh_token).toBeUndefined();

    // The token is copied again for every turn: a refreshed one reaches the resume.
    writeFileSync(join(brand, "oauth_creds.json"), JSON.stringify({ access_token: "synthetic-access-2", refresh_token: "synthetic-refresh", expiry_date: Date.now() + 3_600_000 }));
    const resumed = await s.run(["--sandbox-strict", "--resume", id]);
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(s.observations().at(-1)!.geminiHome).toBe(home);
    expect(lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!)).toContain(home);
    // The same directory: the marker the first turn left is still there.
    expect(s.observations().at(-1)!.previous).toBe(s.observations()[0]!.state);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "oauth_creds.json"), "utf8")).access_token).toBe("synthetic-access-2");
  } finally { s.cleanup(); }
}, 30_000);

test("gemini: a strict session whose home was removed refuses the resume with exit 78", async () => {
  const s = turnLaunchFixture("gemini");
  try {
    const first = await s.run(["--sandbox-strict"]);
    expect(first.exitCode, first.stderr).toBe(0);
    const id = first.events.find((event) => event.type === "session_started")!.session_id as string;
    const home = sessionKeyedHomePath(s.parent, id);
    rmSync(home, { recursive: true });
    const resumed = await s.run(["--sandbox-strict", "--resume", id]);
    expect(resumed.exitCalls[0], resumed.stderr).toBe(78);
    expect(resumed.stderr).toContain(`cannot resume session ${id}`);
    expect(existsSync(home)).toBe(false);
  } finally { s.cleanup(); }
}, 30_000);

test("gemini: a session without strict keeps the operator's directory and no private home", async () => {
  const s = turnLaunchFixture("gemini");
  try {
    const turn = await s.run([]);
    expect(turn.exitCode, turn.stderr).toBe(0);
    expect(s.observations().at(-1)!.geminiHome).toBeNull();
    expect(existsSync(s.parent)).toBe(false);
    expect(s.record().harness_home).toBe(stateRoot(s.home, "gemini"));
  } finally { s.cleanup(); }
}, 30_000);

// The harnesses whose settings directory a strict sandbox does not grant
// (src/sandbox-runtime-grants.ts): their turns must be redirected.
const UNGRANTED = new Set(["gemini", "qwen"]);

test.each(TURN_LAUNCH_AGENTS)("%s: a strict session with no other option completes a turn, and a home its turn is redirected to is granted", async (agent) => {
  const s = turnLaunchFixture(agent);
  try {
    const result = await s.run(["--sandbox-strict"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.driveError).toBeUndefined();
    expect(result.events.find((event) => event.type === "turn_completed")?.finish).toBe("end");
    const seen = s.observations().at(-1)!;
    const allows = lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!);
    const redirects = [seen.piDir, seen.geminiHome, seen.copilotHome, seen.gooseRoot, seen.qwenHome ?? null]
      .filter((path): path is string => path !== null && path.includes(".codemux-hermetic"));
    for (const path of redirects) expect(covered(allows, path), `${path} is not granted by ${allows.join(", ")}`).toBe(true);
    if (UNGRANTED.has(agent)) expect(redirects).toHaveLength(1);
  } finally { s.cleanup(); }
}, 30_000);
