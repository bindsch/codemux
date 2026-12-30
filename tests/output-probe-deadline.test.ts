import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOutputProbe, versionAnswer } from "../src/output-probe.js";

// 2026-12-29: `scode --version` printed `scode 0.7.3` and exited 0, and the
// launch was refused because it "did not answer within 120000ms". At the
// deadline codemux read the process table before it sent the signal; under
// load that took up to 20 s, scode answered and exited meanwhile (so the
// signal got EPERM), and output read after the deadline was not judged.

const root = mkdtempSync(join(tmpdir(), "codemux-probe-deadline-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fake(name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const probe = (name: string, body: string) =>
  runOutputProbe([fake(name, body)], { cwd: root, env: {}, timeoutMs: 1_000 }, versionAnswer(/scode (\d+\.\d+\.\d+)/));

// The signal is ignored here, which leaves the same time between the
// deadline and the end of the process as a slow table read did.
const LATE = "trap '' TERM\n/bin/sleep 1.6";

describe("a probe that answers between its deadline and its end", () => {
  test("is accepted when it printed its whole answer and exited 0", async () => {
    expect(await probe("answers", `${LATE}\necho 'scode 0.7.3'`))
      .toEqual({ stdout: "scode 0.7.3\n", stderr: "", exitCode: 0, success: true });
  }, 20_000);

  test.each([
    ["a failing exit", "echo 'scode 0.7.3'\nexit 7"],
    ["an incomplete answer", "printf 'scode'"],
    ["no answer", ":"],
  ])("still times out on %s", async (_name, ending) => {
    const result = await probe("late", `${LATE}\n${ending}`);
    expect(result.exitCode).toBe(124);
    expect(result.timedOut).toBe(true);
  }, 20_000);
});
