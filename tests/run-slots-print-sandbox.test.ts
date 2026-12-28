// The preview printed no --keep-env for CODEMUX_RUN_SLOTS where the real run
// passes it (review of 2026-12-28).
import { expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { launchInRunSlot } from "../src/run-slots.js";
import type { RunRequest } from "../src/types.js";

const adapter = getAdapter("claude");
const ok = { stdout: "", stderr: "", exitCode: 0, success: true };

test.each([
  [undefined, { CODEMUX_RUN_SLOTS: "0" }, true],
  [undefined, { CODEMUX_RUN_SLOTS: "off" }, true],
  [2, { CODEMUX_RUN_SLOTS: "0" }, true],
  [2, {}, true],
  [undefined, { CODEMUX_RUN_SLOTS: "3" }, true],
  [undefined, {}, false],
  [false, {}, false],
] as [number | false | undefined, NodeJS.ProcessEnv, boolean][])(
  "runSlots %p with %j: --print-sandbox passes the exemption on exactly when the real run does", async (configured, environment, expected) => {
    for (const printSandbox of [false, true]) {
      let held: boolean | undefined;
      await launchInRunSlot(configured, adapter, {} as RunRequest, { sandbox: true, requestedAutonomy: "read-only", printSandbox }, {
        environment, directory: "/nonexistent-codemux-slots",
        acquire: async () => ({ index: 0, waitedMs: 0, waited: false, release: () => {} }),
        launch: async (_adapter, _request, options) => { held = options.runSlotHeld; return ok; },
      });
      expect([printSandbox, held]).toEqual([printSandbox, expected]);
    }
  });
