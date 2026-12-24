/** Review 17, edges 1: `codemux calls --kind session --since` keeps the
 * closing record of a session that began before the cutoff and ran a
 * turn inside the window. The kind filter used to run before the pass
 * that collects the sessions with an in-window turn, so under
 * `--kind session` no turn was ever seen and the summary and its cost
 * were dropped. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { CALL_LOG_ENV } from "../src/call-log.js";
import { registerCallsCommand } from "../src/calls-command.js";
import { iso, MINUTE, record } from "./helpers/calls-records.js";

async function calls(lines: string[], args: string[]): Promise<{ out: string[]; err: string[]; code: number }> {
  const dir = mkdtempSync(join(tmpdir(), "codemux-calls-kind-"));
  writeFileSync(join(dir, "calls.jsonl"), `${lines.join("\n")}\n`);
  const previous = process.env[CALL_LOG_ENV];
  process.env[CALL_LOG_ENV] = join(dir, "calls.jsonl");
  const captured = { out: [] as string[], err: [] as string[], code: 0 };
  const out = console.log, err = console.error;
  console.log = (line: string) => void captured.out.push(line);
  console.error = (line: string) => void captured.err.push(line);
  const program = new Command();
  registerCallsCommand(program, (code) => { captured.code = code; });
  try {
    await program.parseAsync(["calls", ...args], { from: "user" });
  } finally {
    console.log = out;
    console.error = err;
    if (previous === undefined) delete process.env[CALL_LOG_ENV];
    else process.env[CALL_LOG_ENV] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
  return captured;
}

const LEDGER = [
  // s1 began three hours ago and ran a turn ten minutes ago.
  record({ ts: iso(3 * 60 * MINUTE), kind: "session_turn", sessionId: "s1", input: 10 }),
  record({ ts: iso(10 * MINUTE), kind: "session_turn", sessionId: "s1", input: 20 }),
  record({ ts: iso(3 * 60 * MINUTE), kind: "session", sessionId: "s1", cost: 2 }),
  // s2 began and ended outside the window.
  record({ ts: iso(4 * 60 * MINUTE), kind: "session_turn", sessionId: "s2", input: 5 }),
  record({ ts: iso(4 * 60 * MINUTE), kind: "session", sessionId: "s2", cost: 7 }),
  // Another agent's recent turn under s2's id admits nothing for claude.
  record({ ts: iso(5 * MINUTE), kind: "session_turn", agent: "zai", sessionId: "s2", input: 1 }),
];

test("--kind session --since keeps the closing of a session with a turn inside the window", async () => {
  const listed = await calls(LEDGER, ["--kind", "session", "--since", "1h", "-a", "claude", "--json", "--sum"]);
  expect(listed.code).toBe(0);
  const rows = listed.out.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { kind: string; session_id: string });
  // Only the closing record is listed: the kind filter still hides the turns.
  expect(rows.map((row) => `${row.kind}:${row.session_id}`)).toEqual(["session:s1"]);
  const totals = listed.out.find((line) => line.startsWith("Totals"));
  expect(totals).toContain("Totals over 1 record(s)");
  expect(totals).toContain("cost=$2");
});

test("--kind session --since still drops a session with no turn inside the window", async () => {
  const listed = await calls(LEDGER.slice(3), ["--kind", "session", "--since", "1h", "-a", "claude", "--json"]);
  expect(listed.out).toEqual([]);
  expect(listed.err.join("\n")).toContain("no matching calls");
});
