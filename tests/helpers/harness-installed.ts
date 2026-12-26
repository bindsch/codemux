/**
 * Runs a call with the harness and scode reported as installed.
 *
 * `resolveSessionRequest` ends with two availability checks. Each prints
 * "<agent> is not installed" and calls `process.exit(1)`, which ends the
 * whole test process when no test replaces `process.exit`. A test that
 * expects an accepted session request therefore passed only on a machine
 * with that harness on PATH (CI run 51688962259: the Linux runner has no
 * gemini and no openhands). The base adapter's check is the one replaced:
 * the adapters that define their own (cursor, qwen) are not covered.
 */
import { spyOn } from "bun:test";
import { BaseAdapter } from "../../src/adapters/base.js";
import * as cliRuntime from "../../src/cli-runtime.js";

export function withHarnessInstalled<T>(call: () => T): T {
  const mocks = [
    spyOn(BaseAdapter.prototype, "isAvailable").mockReturnValue(true),
    spyOn(cliRuntime, "isScodeAvailable").mockReturnValue(true),
  ];
  try { return call(); } finally { for (const mock of mocks) mock.mockRestore(); }
}
