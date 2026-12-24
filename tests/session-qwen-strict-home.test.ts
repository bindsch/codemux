/** A strict Qwen session through the real `codemux session` command over
 * the scenario fake (tests/helpers/session-turn-launch.ts): every turn
 * runs from the session's own Qwen home, which the sandbox is granted and
 * a resume finds again. No harness or provider is used. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stateRoot, turnLaunchFixture } from "./helpers/session-turn-launch.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

/** The `--allow` values of the last recorded scode invocation. */
function lastAllows(path: string): string[] {
  const argv = readFileSync(path, "utf8").split("BEGIN\n").at(-1)!.split("\n");
  return argv.flatMap((value, index) => value === "--allow" ? [argv[index + 1]!] : []);
}

test("qwen: a strict session and its resume run from one granted session home", async () => {
  const s = turnLaunchFixture("qwen");
  try {
    const brand = stateRoot(s.home, "qwen");
    const first = await s.run(["--sandbox-strict"]);
    expect(first.exitCode, first.stderr).toBe(0);
    const id = first.events.find((event) => event.type === "session_started")!.session_id as string;
    const home = join(brand, ".codemux-hermetic", "strict-sessions", id);
    expect(existsSync(home)).toBe(true);
    expect(lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!)).toContain(home);
    expect(s.observations().at(-1)!.qwenHome).toBe(home);
    // Qwen keeps no hermetic-style private home: the session names none.
    expect(first.events.find((event) => event.type === "session_started")!.private_home ?? null).toBeNull();

    const resumed = await s.run(["--sandbox-strict", "--resume", id]);
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!)).toContain(home);
    expect(s.observations().at(-1)!.qwenHome).toBe(home);
  } finally { s.cleanup(); }
}, 30_000);

test("qwen: a session without strict keeps the operator's Qwen home and no grant", async () => {
  const s = turnLaunchFixture("qwen");
  try {
    const brand = stateRoot(s.home, "qwen");
    const turn = await s.run([]);
    expect(turn.exitCode, turn.stderr).toBe(0);
    // No redirect reaches the child: Qwen uses its own home.
    expect(s.observations().at(-1)!.qwenHome).toBeNull();
    expect(lastAllows(s.env.CODEMUX_TEST_SCODE_ARGV!).some((path) => path.includes("strict-sessions"))).toBe(false);
    expect(existsSync(join(brand, ".codemux-hermetic"))).toBe(false);
  } finally { s.cleanup(); }
}, 30_000);

// Review round 10 (S2): the session's transcript is in its home, so a
// resume without the home is refused instead of starting from an empty one.
test.each([["--sandbox-strict"], ["--experiment-project-settings"]])("qwen: a %s session whose home was removed refuses the resume with exit 78", async (flag) => {
  const s = turnLaunchFixture("qwen");
  try {
    const flags = flag === "--experiment-project-settings" ? ["--hermetic", flag] : [flag];
    const first = await s.run(flags);
    expect(first.exitCode, first.stderr).toBe(0);
    const id = first.events.find((event) => event.type === "session_started")!.session_id as string;
    const home = join(stateRoot(s.home, "qwen"), ".codemux-hermetic", "strict-sessions", id);
    expect(existsSync(home)).toBe(true);
    rmSync(home, { recursive: true });
    const resumed = await s.run([...flags, "--resume", id]);
    expect(resumed.exitCalls[0], resumed.stderr).toBe(78);
    expect(resumed.stderr).toContain(`cannot resume session ${id}`);
    expect(resumed.stderr).toContain("is missing");
    expect(existsSync(home)).toBe(false);
  } finally { s.cleanup(); }
}, 30_000);
