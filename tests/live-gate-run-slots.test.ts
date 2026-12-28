import { expect, test } from "bun:test";
import { withoutRunSlotLimit } from "../scripts/live-gate/options.js";
import { ProbeRunner } from "../scripts/live-gate/runner.js";

// 2026-12-28: the gate stood still for 30 minutes on its first two probes,
// behind other sessions' runs that held every slot.
test("a probe child of the gate runs without the slot limit", async () => {
  const { CODEMUX_RUN_SLOTS: _unset, ...rest } = process.env;
  const print = [process.execPath, "-e", "console.log('slots=' + process.env.CODEMUX_RUN_SLOTS)"];
  const result = await new ProbeRunner(withoutRunSlotLimit(rest)).run(print, "slots=0", 60);
  expect(result.status).toBe("PASS");
});

test("a slot limit the caller set for the gate is kept", () => {
  expect(withoutRunSlotLimit({ CODEMUX_RUN_SLOTS: "3" }).CODEMUX_RUN_SLOTS).toBe("3");
});

// Review of 2.3.3: resolveRunSlots reads a blank value as unset and falls
// back to the configured limit, so a blank value kept the gate waiting.
test("a blank slot limit counts as unset", () => {
  for (const blank of ["", "  "]) {
    expect(withoutRunSlotLimit({ CODEMUX_RUN_SLOTS: blank }).CODEMUX_RUN_SLOTS).toBe("0");
  }
});

// CI of 2.3.3 (run 52231356597): the gate set the variable in the process
// environment. A test that calls main() in-process then left it set, and
// 90 later tests of other files failed.
test("the environment it is given is not changed", () => {
  const env: Record<string, string | undefined> = { PATH: "/bin" };
  withoutRunSlotLimit(env);
  expect(env).toEqual({ PATH: "/bin" });
});
