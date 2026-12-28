import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import * as runtime from "../src/cli-runtime.js";
import { probeEnvironment } from "../src/environment.js";
import { assertSupportedHarnessVersion } from "../src/harness-compatibility.js";
import { prepareExperimentRuns } from "../src/launch/experiment-arms.js";
import { launchNeedsVersion } from "../src/launch/version-required.js";
import * as outputProbe from "../src/output-probe.js";
import type { RunContext } from "../src/run-context.js";
import type { AgentId, RunRequest } from "../src/types.js";
import * as throttle from "../src/throttle.js";
import { readUsagemuxVersion } from "../src/usage.js";
import { VersionProbeTimeoutError } from "../src/version-probe-timeout.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";

const timedOut = async () => ({ stdout: "", stderr: "", exitCode: 124, success: false, timedOut: true as const });

// Review of 2026-12-28, round 5: Gemini has no run contract, and the read
// made for its experiment turned two timeouts into null. The release pin then
// reported a protocol failure with exit 1.
test("a double timeout of Gemini's own version read exits 75 before its release pin is checked", async () => {
  const created = createFakeBinaryEnv({ scode: "exit 0", gemini: "exit 7" });
  const probe = spyOn(outputProbe, "runOutputProbe").mockImplementation(timedOut as never);
  const gate = spyOn(runtime, "assertHarnessSupported").mockResolvedValue(null);
  const pinned: unknown[] = [];
  try {
    const context = { experimentGemini: { prepare: async (version: unknown) => { pinned.push(version); } } } as unknown as RunContext;
    const request = { agent: "gemini", prompt: "p", autonomy: "read-only", experimentMcp: "spec.json", passthroughEnv: [] } as unknown as RunRequest;
    const failure = await prepareExperimentRuns(new GeminiAdapter(), request, { sandbox: true } as never, context, created.env)
      .then(() => "prepared", (error: unknown) => error);
    expect(failure).toBeInstanceOf(VersionProbeTimeoutError);
    expect(runtime.unexpectedErrorExitCode(failure)).toBe(75);
    expect((failure as Error).message).toContain("the gemini version probe timed out");
    expect(pinned).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally { gate.mockRestore(); probe.mockRestore(); created.cleanup(); }
});

// The same loss on a plain run: the gate warned about the timeout and
// returned null, and `--tools none` then refused the harness as unverified.
test("a launch that needs the version fails with the timeout, not as an unverified harness", async () => {
  for (const [agent, override] of [["codex", false], ["codex", true], ["cline", true]] as const) {
    const gate = (versionRequired: boolean) => assertSupportedHarnessVersion({
      agent, binary: `/nonexistent/${agent}`, binaryName: agent, workdir: "/", probeEnvironment: probeEnvironment({}), override,
      versionRequired, probe: { run: timedOut as never },
    });
    await expect(gate(true)).rejects.toBeInstanceOf(VersionProbeTimeoutError);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try { expect(await gate(false)).toBeNull(); } finally { warn.mockRestore(); }
  }
});

test("Codex's tool-free catalog and Cline's tool inventory need the version, on every command that starts them", () => {
  const needs = (agent: AgentId, tools?: "none", autonomy?: "read-only" | "low", experimentMcp?: string) =>
    launchNeedsVersion({ agent, tools, autonomy, experimentMcp });
  expect([needs("codex", "none", "low"), needs("cline", "none")]).toEqual([true, true]);
  expect([needs("codex", "none", "read-only"), needs("codex", "none"), needs("codex", undefined, "low"),
    needs("codex", "none", "low", "spec.json"), needs("cline"), needs("claude", "none", "low")]).toEqual(Array(6).fill(false));
  for (const [file, request] of [["run-command.ts", "request"], ["check-command.ts", "baseRequest"], ["session/cli-launch.ts", "runLike"]] as const) {
    expect(readFileSync(join(import.meta.dir, "../src", file), "utf8")).toContain(`launchNeedsVersion(${request})\n`);
  }
});

// Review of 2026-12-28, round 6: the bound was 10 s at background priority
// too, where a version probe that takes 0.3 s did not finish in 30 s.
test("doctor's usagemux version probe has a scaled bound and one retry, and names both when it timed out", async () => {
  const created = createFakeBinaryEnv({ usagemux: "exit 0" });
  const bounds: number[] = [];
  let replies: unknown[] = [];
  const probe = spyOn(outputProbe, "runOutputProbe").mockImplementation((async (_command: string[], options: { timeoutMs: number }) => {
    bounds.push(options.timeoutMs);
    return replies.shift() ?? await timedOut();
  }) as never);
  /** The read of a codemux whose internal bounds are multiplied by `factor`. */
  const read = async (factor: number) => {
    const scaled = spyOn(throttle, "internalBoundMs").mockImplementation((ms) => ms * factor);
    try { return await readUsagemuxVersion(import.meta.dir, created.env); } finally { scaled.mockRestore(); }
  };
  try {
    expect(await read(1)).toEqual({ version: null, belowMinimum: false,
      issue: "usagemux --version did not answer within 10 s, nor within 30 s on the retry" });
    expect(bounds.splice(0)).toEqual([10_000, 30_000]);
    replies = [await timedOut(), { stdout: "usagemux 99.0.0\n", stderr: "", exitCode: 0, success: true }];
    expect(await read(4)).toEqual({ version: "99.0.0", belowMinimum: false, issue: null });
    expect(bounds.splice(0)).toEqual([40_000, 120_000]);
  } finally { probe.mockRestore(); created.cleanup(); }
});
