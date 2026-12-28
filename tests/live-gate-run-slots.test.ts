import { afterEach, expect, test } from "bun:test";
import { bypassRunSlots } from "../scripts/live-gate/options.js";
import { ProbeRunner } from "../scripts/live-gate/runner.js";

const before = process.env.CODEMUX_RUN_SLOTS;
afterEach(() => {
  if (before === undefined) delete process.env.CODEMUX_RUN_SLOTS;
  else process.env.CODEMUX_RUN_SLOTS = before;
});

// 2026-12-28: the gate stood still for 30 minutes on its first two probes,
// behind other sessions' runs that held every slot.
test("a probe child of the gate runs without the slot limit", async () => {
  delete process.env.CODEMUX_RUN_SLOTS;
  bypassRunSlots(process.env);
  // Through the gate's own runner: Bun hands a child spawned without an
  // `env` key the environment from startup, not this change.
  const print = [process.execPath, "-e", "console.log('slots=' + process.env.CODEMUX_RUN_SLOTS)"];
  const result = await new ProbeRunner().run(print, "slots=0", 60);
  expect(result.status).toBe("PASS");
});

test("a slot limit the caller set for the gate is kept", () => {
  const env: Record<string, string | undefined> = { CODEMUX_RUN_SLOTS: "3" };
  bypassRunSlots(env);
  expect(env.CODEMUX_RUN_SLOTS).toBe("3");
});

// Review of 2.3.3: resolveRunSlots reads a blank value as unset and falls
// back to the configured limit, so a blank value kept the gate waiting.
test("a blank slot limit counts as unset", () => {
  for (const blank of ["", "  "]) {
    const env: Record<string, string | undefined> = { CODEMUX_RUN_SLOTS: blank };
    bypassRunSlots(env);
    expect(env.CODEMUX_RUN_SLOTS).toBe("0");
  }
});
