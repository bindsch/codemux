/**
 * doctor and a version probe that timed out (review of the 2.3.0 timing
 * change, round 2). The launch gate reads a timeout as a slow machine: it
 * retries, then exits 75 or warns. The doctor row must agree on every
 * contract, including the ones that refuse a version they cannot read
 * (Copilot, Cline): the timeout with its bound, never "below minimum".
 */

import { describe, expect, test } from "bun:test";
import { unreadableVersionState } from "../src/doctor-harness-row.js";
import { remedyFor } from "../src/doctor-remedies.js";
import { HARNESS_CONTRACTS } from "../src/harness-contracts.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";
import { fakeScodeHelp, fakeUsagemux, fixtureHome, runDoctor } from "./helpers/doctor.js";

describe("a timed-out version probe in a doctor row", () => {
  test("the contracts under test refuse an unreadable version", () => {
    expect(HARNESS_CONTRACTS.copilot?.unknownVersion).toBe("refuse");
    expect(HARNESS_CONTRACTS.cline?.unknownVersion).toBe("refuse");
  });

  test("a timeout is VERSION-UNREADABLE on a refusing contract, not below minimum", () => {
    expect(unreadableVersionState("copilot", { timedOut: true })).toBe("VERSION-UNREADABLE");
    expect(unreadableVersionState("cline", { timedOut: true })).toBe("VERSION-UNREADABLE");
    expect(unreadableVersionState("claude", { timedOut: true })).toBe("VERSION-UNREADABLE");
  });

  test("an answer that named no version keeps the launch gate's split", () => {
    expect(unreadableVersionState("copilot", {})).toBe("VERSION-BELOW-MIN");
    expect(unreadableVersionState("cline", { timedOut: false })).toBe("VERSION-BELOW-MIN");
    expect(unreadableVersionState("claude", {})).toBe("VERSION-UNREADABLE");
  });

  test("the remedy names the machine and what a launch does, not an upgrade", () => {
    const refusing = remedyFor("copilot", "VERSION-UNREADABLE", { probeTimedOut: true, refusesUnknownVersion: true });
    expect(refusing).toContain("a slow or overloaded machine, not an unsupported copilot release");
    expect(refusing).toContain("exits 75");
    expect(refusing).not.toContain("upgrade");
    expect(refusing).not.toContain("CODEMUX_ALLOW_UNTESTED_HARNESS");
    const warning = remedyFor("claude", "VERSION-UNREADABLE", { probeTimedOut: true });
    expect(warning).toContain("then warns and continues");
    expect(warning).not.toContain("exits 75");
    // The remedy for an answer without a version is unchanged.
    expect(remedyFor("claude", "VERSION-UNREADABLE")).toContain("run the harness's own --version");
  });

  test("doctor shows the timeout with its bound for copilot, and no below-minimum verdict", async () => {
    const fake = createFakeBinaryEnv({
      scode: fakeScodeHelp(),
      usagemux: fakeUsagemux(),
      copilot: "sleep 5",
    });
    try {
      const result = await runDoctor(["--only", "copilot", "--timeout", "1"], {
        path: fake.env.PATH!,
        home: fixtureHome(),
      });
      expect(result.output).toContain("unreadable (timed out after 1 s)");
      expect(result.output).not.toContain("VERSION-BELOW-MIN");
      expect(result.output).toContain("not an unsupported copilot release");
      expect(result.output).toContain("exits 75");
    } finally {
      fake.cleanup();
    }
  }, 15_000);
});
