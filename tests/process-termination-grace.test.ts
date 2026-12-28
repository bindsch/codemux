// A run's own termination grace (`terminationGraceMs`, a Claude launch on
// the shared login) together with the throttle scaling of the runner's
// waits, and the stderr stop reason beside the runner's other diagnostics
// (src/process-runner-exit.ts).
import { describe, expect, test } from "bun:test";
import { capturedStderr, signaledPeerWaitMs, terminationBounds } from "../src/process-runner-exit.js";
import { createThrottle } from "../src/throttle.js";

const throttleWith = (priorities: number[]) => {
  let reads = 0;
  const throttle = createThrottle({
    environment: {},
    readPriority: () => { reads += 1; return priorities.length > 1 ? priorities.shift()! : priorities[0]!; },
    report: () => {},
  });
  return { bounds: throttle.boundsMs, reads: () => reads };
};

describe("the waits of one termination with a run's own grace", () => {
  test("no grace, or a shorter one, leaves the scaled bounds as they are", () => {
    expect(terminationBounds(throttleWith([31]).bounds)).toEqual({ forceKillMs: 2_000, giveUpMs: 3_000 });
    expect(terminationBounds(throttleWith([31]).bounds, 500)).toEqual({ forceKillMs: 2_000, giveUpMs: 3_000 });
    expect(terminationBounds(throttleWith([4]).bounds, 5_000)).toEqual({ forceKillMs: 8_000, giveUpMs: 12_000 });
  });

  test("a longer grace moves the SIGKILL delay and the pipe give-up by the same amount", () => {
    expect(terminationBounds(throttleWith([31]).bounds, 10_000)).toEqual({ forceKillMs: 10_000, giveUpMs: 11_000 });
    // Throttled: the grace is the caller's value and is not scaled; the pipe give-up keeps its scaled distance.
    expect(terminationBounds(throttleWith([4]).bounds, 10_000)).toEqual({ forceKillMs: 10_000, giveUpMs: 14_000 });
  });

  test("the bounds come from one reading of the factor", () => {
    const { bounds, reads } = throttleWith([31, 4]);
    expect(terminationBounds(bounds, 10_000)).toEqual({ forceKillMs: 10_000, giveUpMs: 11_000 });
    expect(reads()).toBe(1);
  });

  test("the wait for peers after a signal grows by what the grace adds, from one reading", () => {
    expect(signaledPeerWaitMs(0, throttleWith([31]).bounds)).toBe(8_000);
    expect(signaledPeerWaitMs(10_000, throttleWith([31]).bounds)).toBe(8_000 + 8_000);
    expect(signaledPeerWaitMs(1_000, throttleWith([31]).bounds)).toBe(8_000);
    expect(signaledPeerWaitMs(10_000, throttleWith([4]).bounds)).toBe(32_000 + 2_000);
    const { bounds, reads } = throttleWith([31, 4]);
    signaledPeerWaitMs(10_000, bounds);
    expect(reads()).toBe(1);
  });
});

describe("the stderr of a finished run", () => {
  const state = { timedOut: false, signaled: false, timeoutMs: 1_000, pipesAbandoned: false, stdinOrphan: false, leftoverStopped: false };

  test("a stop rule's reason follows the child's stderr on its own line", () => {
    expect(capturedStderr("harness said no", { ...state, stopReason: "codemux: stopped" })).toBe("harness said no\ncodemux: stopped\n");
    expect(capturedStderr("", { ...state, stopReason: "codemux: stopped" })).toBe("codemux: stopped\n");
  });

  // Review of the parity merge, round 2, finding 5.
  test("a stopped run says that a process out of reach still holds its output or its input", () => {
    const text = capturedStderr("", { ...state, stopReason: "codemux: stopped", pipesAbandoned: true, stdinOrphan: true });
    expect(text.split("\n")).toEqual(["codemux: stopped",
      "Note: a process out of the runner's reach kept the output open after the stop; it may still be running",
      "Note: a process out of the runner's reach kept the input open after the child exited; it may still be running", ""]);
  });

  test("a timeout and a signal come before the stop reason; the leftover note comes after none of them", () => {
    expect(capturedStderr("x\n", { ...state, timedOut: true, stopReason: "stopped" })).toBe("x\nError: agent timed out after 1000ms\n");
    expect(capturedStderr("x\n", { ...state, signaled: true, stopReason: "stopped" })).toBe("x\nError: agent interrupted by a signal\n");
    expect(capturedStderr("x\n", { ...state, leftoverStopped: true, stopReason: "stopped" })).toBe("x\nstopped\n");
  });

  test("without a reason the parity notes are unchanged", () => {
    expect(capturedStderr("x", { ...state, stopReason: null })).toBe("x");
    expect(capturedStderr("x", { ...state, leftoverStopped: true }))
      .toBe("x\nNote: a process the agent left running kept the output open after the agent exited; codemux stopped it\n");
  });
});
