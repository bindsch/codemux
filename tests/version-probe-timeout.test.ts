import { describe, expect, test } from "bun:test";
import { unexpectedErrorExitCode } from "../src/cli-runtime.js";
import { probeEnvironment } from "../src/environment.js";
import { boundSeconds } from "../src/version-probe-timeout.js";
import {
  assertSupportedHarnessVersion,
  HarnessVersionError,
  VERSION_PROBE_RETRY_FACTOR,
  VersionProbeTimeoutError,
  type VersionProbeOptions,
} from "../src/harness-compatibility.js";

type Outcome = "timeout" | "no-version" | string;

/** A probe that answers from a list and records the bound of each call. */
const fakeProbe = (outcomes: Outcome[]) => {
  const bounds: number[] = [];
  const run = (async (_command: string[], options: { timeoutMs?: number }) => {
    bounds.push(options.timeoutMs ?? -1);
    const outcome = outcomes.shift() ?? "timeout";
    if (outcome === "timeout") return { stdout: "", stderr: "", exitCode: 124, success: false, timedOut: true };
    const stdout = outcome === "no-version" ? "hello\n" : `${outcome}\n`;
    return { stdout, stderr: "", exitCode: 0, success: true };
  }) as unknown as NonNullable<VersionProbeOptions["run"]>;
  return { run, bounds };
};

const BINARY = "/nonexistent/codemux-test/kimi";

const gate = (
  probe: ReturnType<typeof fakeProbe>,
  extra: { agent?: "kimi" | "opencode"; minimumOverride?: string; override?: boolean } = {}
) =>
  assertSupportedHarnessVersion({
    agent: extra.agent ?? "kimi",
    binary: BINARY,
    binaryName: extra.agent ?? "kimi",
    workdir: "/",
    probeEnvironment: probeEnvironment({}),
    override: extra.override ?? false,
    minimumOverride: extra.minimumOverride,
    probe: { run: probe.run },
  });

const captureWarnings = async (body: () => Promise<unknown>): Promise<string[]> => {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (line: string) => void lines.push(String(line));
  try {
    await body();
  } finally {
    console.warn = original;
  }
  return lines;
};

describe("a version probe that timed out is not an unreadable version", () => {
  test("two timeouts under a session floor fail with the timeout error and exit code 75", async () => {
    const probe = fakeProbe(["timeout", "timeout"]);
    let caught: unknown;
    try {
      await gate(probe, { minimumOverride: "2.5.2" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VersionProbeTimeoutError);
    expect(caught).not.toBeInstanceOf(HarnessVersionError);
    const error = caught as VersionProbeTimeoutError;
    expect(probe.bounds).toHaveLength(2);
    expect(probe.bounds[1]).toBe(probe.bounds[0]! * VERSION_PROBE_RETRY_FACTOR);
    expect(error.message).toContain("version probe timed out");
    expect(error.message).toContain(BINARY);
    expect(error.message).toContain(`${probe.bounds[0]! / 1000} s`);
    expect(error.message).toContain(`${probe.bounds[1]! / 1000} s`);
    expect(error.message).not.toContain("session floor");
    expect(error.message).not.toContain("CODEMUX_ALLOW_UNTESTED_HARNESS");
    expect(error.exitCode).toBe(75);
    expect(unexpectedErrorExitCode(error)).toBe(75);
  });

  test("a timeout followed by an answer on the retry passes the gate", async () => {
    const probe = fakeProbe(["timeout", "2.11.0"]);
    const warnings = await captureWarnings(async () => {
      expect(await gate(probe, { minimumOverride: "2.5.2" })).toBe("2.11.0");
    });
    expect(probe.bounds).toHaveLength(2);
    expect(warnings.join("\n")).not.toContain("timed out");
  });

  test("a probe that answered without a version is still refused under a floor, with no retry", async () => {
    const probe = fakeProbe(["no-version"]);
    let caught: unknown;
    try {
      await gate(probe, { minimumOverride: "2.5.2" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessVersionError);
    expect((caught as Error).message).toContain("cannot confirm the session floor 2.5.2");
    expect(unexpectedErrorExitCode(caught)).toBe(1);
    expect(probe.bounds).toHaveLength(1);
  });

  test("a below-floor version is still refused", async () => {
    const probe = fakeProbe(["2.5.1"]);
    await expect(gate(probe, { minimumOverride: "2.5.2" })).rejects.toThrow("older than the 2.5.2");
  });

  test("two timeouts on a plain run warn and continue, as an unreadable version does", async () => {
    const probe = fakeProbe(["timeout", "timeout"]);
    const warnings = await captureWarnings(async () => {
      expect(await gate(probe, { agent: "opencode" })).toBeNull();
    });
    expect(probe.bounds).toHaveLength(2);
    expect(warnings.join("\n")).toContain("version probe timed out");
    expect(warnings.join("\n")).toContain(BINARY);
  });

  test("the override turns the timeout failure into a warning", async () => {
    const probe = fakeProbe(["timeout", "timeout"]);
    const warnings = await captureWarnings(async () => {
      expect(await gate(probe, { minimumOverride: "2.5.2", override: true })).toBeNull();
    });
    expect(warnings.join("\n")).toContain("version probe timed out");
    expect(warnings.join("\n")).toContain("CODEMUX_ALLOW_UNTESTED_HARNESS=1");
  });
});

test("a bound is named to the millisecond, so the shortest one is not 0 s (2.3.1 merge review, finding 8)", () => {
  // `doctor --timeout 0.001` is accepted and runs under a 1 ms bound.
  expect([1, 49, 1_234, 1_500, 10_000].map(boundSeconds)).toEqual(["0.001 s", "0.049 s", "1.234 s", "1.5 s", "10 s"]);
  expect(new VersionProbeTimeoutError("kimi", BINARY, 1, 3).message).toContain("within 0.001 s, nor within 0.003 s");
});
