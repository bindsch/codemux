/** `session --resume <id> --rebind-cwd` on pi. pi 0.85.1 finds a
 * --session-id among the current directory's sessions only, so the turn
 * that moves a session forks the old file into the new directory under
 * the same id. Seen live on 2026-12-09 on Linux: after the move, the next
 * turn reported the new directory from pwd and recalled the first turn. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piNativeSessionDir } from "../src/pi-launch.js";
import { buildPiDriverTurnCommand } from "../src/session/pi-driver.js";
import { piRebindForkSource } from "../src/session/pi-rebind.js";
import { buildPiSessionCommand } from "../src/session/pi-session.js";
import { CWD_REBIND } from "../src/session/rebind-state.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/pi-rebind-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => Object.assign(CWD_REBIND, { from: null, to: null }));
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
const agentDir = join(root, "agent");
const from = join(root, "old"), to = join(root, "new");
const oldDir = piNativeSessionDir(agentDir, from);
const sessionFile = (directory: string, id: string, cwd: string, stamp = "2026-12-09T10-00-00-000Z") => {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${stamp}_${id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n{"type":"message"}\n`);
  return path;
};
const source = sessionFile(oldDir, ID, from);

test("the moving turn forks the old directory's session file", () => {
  expect(piRebindForkSource(ID, from, to, agentDir)).toBe(source);
  // No move, no agent directory, or the same directory: nothing to fork.
  expect(piRebindForkSource(ID, null, to, agentDir)).toBeNull();
  expect(piRebindForkSource(ID, from, undefined, agentDir)).toBeNull();
  expect(piRebindForkSource(ID, from, to, undefined)).toBeNull();
  expect(piRebindForkSource(ID, from, from, agentDir)).toBeNull();
  // Another session's file, or a file whose header names another id, is not a source.
  // Review of 2026-12-10: with no source in either directory pi would start
  // an empty session under the same id, so the move is refused.
  expect(() => piRebindForkSource("2b91a970-7a85-421e-b9d0-09b06665b637", from, to, agentDir)).toThrow("refusing to start it empty");
  const lying = join(root, "lying");
  mkdirSync(piNativeSessionDir(agentDir, lying), { recursive: true });
  writeFileSync(join(piNativeSessionDir(agentDir, lying), `x_${ID}.jsonl`), `${JSON.stringify({ type: "session", id: "other" })}\n`);
  expect(() => piRebindForkSource(ID, lying, to, agentDir)).toThrow("refusing to start it empty");
  // An unreadable or empty header is not a source either.
  const broken = join(root, "broken");
  mkdirSync(piNativeSessionDir(agentDir, broken), { recursive: true });
  writeFileSync(join(piNativeSessionDir(agentDir, broken), `x_${ID}.jsonl`), "not json\n");
  expect(() => piRebindForkSource(ID, broken, to, agentDir)).toThrow("refusing to start it empty");
});

test("once the new directory holds the session, later turns do not fork again", () => {
  const moved = join(root, "moved");
  const movedDir = piNativeSessionDir(agentDir, moved);
  expect(piRebindForkSource(ID, from, moved, agentDir)).toBe(source);
  sessionFile(movedDir, ID, moved, "2026-12-09T11-00-00-000Z");
  expect(piRebindForkSource(ID, from, moved, agentDir)).toBeNull();
});

test("the turn command carries --fork before --session-id only on the moving turn", () => {
  expect(buildPiSessionCommand({ sessionId: ID, autonomy: "low", forkFrom: source }).slice(0, 9))
    .toEqual(["pi", "--print", "--no-approve", "--mode", "json", "--fork", source, "--session-id", ID]);
  expect(buildPiSessionCommand({ sessionId: ID, autonomy: "low" })).not.toContain("--fork");
  const input = { text: "x", sessionId: ID, firstTurn: false, hermeticHome: null, autonomy: "low" as const, cwd: to, nativeAgentDir: agentDir };
  // No rebind in this process: the plain command.
  expect(buildPiDriverTurnCommand(input)).not.toContain("--fork");
  Object.assign(CWD_REBIND, { from, to });
  const argv = buildPiDriverTurnCommand(input);
  expect(argv[argv.indexOf("--fork") + 1]).toBe(source);
  expect(argv.indexOf("--fork")).toBeLessThan(argv.indexOf("--session-id"));
  // A hermetic session keeps its sessions in its private agent directory.
  const hermetic = buildPiDriverTurnCommand({ ...input, nativeAgentDir: undefined, hermeticHome: agentDir });
  expect(hermetic[hermetic.indexOf("--fork") + 1]).toBe(source);
  // Without either directory nothing is forked.
  expect(buildPiDriverTurnCommand({ ...input, nativeAgentDir: undefined })).not.toContain("--fork");
});

// Review of 2026-12-11: pi can write its session directory. A FIFO under a
// session's name blocked the resume in open(2), and a link redirected the read.
test("a FIFO or a link under the session's name is not read as its file", () => {
  const id = "3b91a970-7a85-421e-b9d0-09b06665b637";
  const here = join(root, "planted-from"), there = join(root, "planted-to");
  const directory = piNativeSessionDir(agentDir, here);
  mkdirSync(directory, { recursive: true });
  execFileSync("mkfifo", [join(directory, `2026-12-11T10-00-00-000Z_${id}.jsonl`)]);
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, `${JSON.stringify({ type: "session", version: 3, id, cwd: here })}\n`);
  symlinkSync(outside, join(directory, `2026-12-11T11-00-00-000Z_${id}.jsonl`));
  expect(() => piRebindForkSource(id, here, there, agentDir)).toThrow("refusing to start it empty");
});
