import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import * as runtime from "../src/cli-runtime.js";
import { ExperimentBridge } from "../src/experiment-bridge.js";
import { ExperimentHttpRelay } from "../src/experiment-relay.js";
import { launchRunRequest } from "../src/launch.js";
import * as scodeFloor from "../src/launch/scode-floor.js";
import type { RunRequest } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";
import { VersionProbeTimeoutError } from "../src/version-probe-timeout.js";

// Review of 2026-12-28, round 4: an experiment run turned the timeout of its
// version probe into a protocol failure with exit 1, so a caller could not
// tell a slow machine from a broken experiment.
test("a version probe timeout of an experiment run exits 75, not as an experiment failure", async () => {
  const adapter = new ClaudeAdapter({
    CODEMUX_CLAUDE_PROVIDER_BASE_URL: "https://example.invalid/v1",
    CODEMUX_CLAUDE_PROVIDER_API_KEY: "synthetic", CODEMUX_CLAUDE_PROVIDER_MODEL: "provider-model",
  });
  const request: RunRequest = { agent: "claude", prompt: "fixture", resultJson: true, experimentMcp: "synthetic.json",
    hermetic: true, sandboxed: true, tools: "none" };
  let cleaned = 0;
  // The first probe answers; the experiment's own floor probe times out.
  let floorProbes = 0;
  const spies = [
    // The installed scode is not the subject: its own check comes earlier.
    spyOn(scodeFloor, "assertEarlyScodeFloor").mockResolvedValue(undefined as never),
    spyOn(adapter, "validateRunRequest").mockImplementation(() => {}),
    spyOn(adapter, "prepareRun").mockReturnValue({ experimentRecording: "/synthetic/recording.jsonl" }),
    spyOn(adapter, "getRunEnv").mockReturnValue({}),
    spyOn(adapter, "buildRunCommand").mockReturnValue(["synthetic"]),
    spyOn(adapter, "cleanupRun").mockImplementation(async () => { cleaned++; }),
    spyOn(runtime, "assertHarnessSupported").mockImplementation(async (...args: unknown[]) => {
      if (args[7] === undefined) return "2.1.280";
      floorProbes++;
      throw new VersionProbeTimeoutError("claude", "/synthetic/claude", 30_000, 90_000);
    }),
    spyOn(runtime, "runSandboxedWithStdin").mockRejectedValue(new Error("the harness must not start")),
  ];
  try {
    const failure = await launchRunRequest(adapter, request, { sandbox: true, requestedAutonomy: "read-only" })
      .then((result) => result, (error: unknown) => error);
    expect(failure).toBeInstanceOf(VersionProbeTimeoutError);
    expect(runtime.unexpectedErrorExitCode(failure)).toBe(75);
    expect(cleaned).toBe(1);
    expect(floorProbes).toBe(1);
  } finally { for (const spy of spies.reverse()) spy.mockRestore(); }
});

// Review of 2026-12-28, round 6: the recording named a `protocol` failure
// while the process exited 75, although no harness had started.
test("the recording of an experiment whose version probe timed out names the timeout, not a protocol failure", async () => {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = mkdtempSync(join(import.meta.dir, "../scratch/version-timeout-"));
  const spec = { name: "experiment", command: process.execPath, args: [], env: [], recording: root };
  const timeout = new VersionProbeTimeoutError("claude", "/synthetic/claude", 30_000, 90_000);
  const request: RunRequest = { agent: "claude", prompt: "fixture", resultJson: true, experimentMcp: "synthetic.json",
    hermetic: true, sandboxed: true, tools: "none" };
  try {
    for (const host of ["bridge", "relay"] as const) {
      const owner = host === "bridge" ? new ExperimentBridge(spec, root, "fixture", {}) : new ExperimentHttpRelay(spec, root, {});
      const adapter = new ClaudeAdapter({});
      const close = async () => { if (owner instanceof ExperimentBridge) await owner.closeProtocol(); else await owner.close(); };
      const spies = [
        spyOn(scodeFloor, "assertEarlyScodeFloor").mockResolvedValue(undefined as never),
        spyOn(adapter, "validateRunRequest").mockImplementation(() => {}),
        spyOn(adapter, "prepareRun").mockReturnValue({ experimentRecording: owner.recordingPath,
          ...(host === "bridge" ? { experimentBridge: owner } : { experimentGemini: { relay: owner, capturedOutput: "" } }) } as never),
        spyOn(adapter, "getRunEnv").mockReturnValue({}),
        spyOn(adapter, "cleanupRun").mockImplementation(close),
        spyOn(runtime, "assertHarnessSupported").mockRejectedValue(timeout),
        spyOn(runtime, "runSandboxedWithStdin").mockRejectedValue(new Error("the harness must not start")),
      ];
      try {
        const failure = await launchRunRequest(adapter, request, { sandbox: true, requestedAutonomy: "read-only" })
          .then((result) => result, (error: unknown) => error);
        // The recording's copy of the timeout is not reported as a failed cleanup.
        expect(failure).toBe(timeout);
      } finally { for (const spy of spies.reverse()) spy.mockRestore(); }
      const records = readFileSync(owner.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records.filter((record) => record.kind === "failure").map((record) => record.code)).toEqual(["version_probe_timeout"]);
      expect(records.at(-1)).toMatchObject({ kind: "run_end", code: "version_probe_timeout", error: timeout.message });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a launch whose cleanup also failed keeps the exit code of its own error", () => {
  const cleanup = new Error("cleanup failed");
  const exit = (error: Error) => runtime.unexpectedErrorExitCode(new AggregateError([error, cleanup], "both", { cause: error }));
  expect(exit(new VersionProbeTimeoutError("claude", "/synthetic/claude", 30_000, 90_000))).toBe(75);
  expect(exit(new UsageRefusalError("refused"))).toBe(64);
  expect(exit(new Error("other"))).toBe(1);
});
