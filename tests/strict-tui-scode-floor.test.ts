import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION, assertStrictTuiScode } from "../src/cli-runtime/strict-tui-scode-floor.js";
import { StrictSandboxRefusalError, strictLaunchFailureExitCode } from "../src/sandbox-command.js";

// Through scode 0.7.0 the macOS strict profile refuses terminal control
// requests, so every TUI fails at startup with setRawMode EPERM. A strict
// interactive launch on macOS is refused below 0.7.1 before anything spawns.
describe("the macOS scode floor of a strict TUI", () => {
  test("the floor is 0.7.1", () => {
    expect(SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION).toBe("0.7.1");
  });

  test("macOS refuses 0.7.0 and older with a usage refusal that names the floor", () => {
    for (const version of ["0.7.0", "0.6.11", "0.7.1-rc.1", "0.7.0+build.9"]) {
      let caught: unknown;
      try { assertStrictTuiScode(version, "darwin"); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(StrictSandboxRefusalError);
      expect(strictLaunchFailureExitCode(caught)).toBe(64);
      expect((caught as Error).message).toContain("requires scode 0.7.1 or newer");
      expect((caught as Error).message).toContain(`scode ${version}`);
    }
  });

  test("macOS accepts 0.7.1 and newer, build metadata ignored", () => {
    for (const version of ["0.7.1", "0.7.1+build.2", "0.7.2", "0.8.0", "1.0.0"]) {
      expect(() => assertStrictTuiScode(version, "darwin")).not.toThrow();
    }
  });

  test("Linux has no such floor", () => {
    for (const version of ["0.6.7", "0.7.0"]) expect(() => assertStrictTuiScode(version, "linux")).not.toThrow();
  });

  test("only the interactive runner applies it, and to every strict form", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "cli-runtime.ts"), "utf8");
    const calls = source.split("\n").filter((line) => line.includes("assertStrictTuiScode(scodeVersion)"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("interactive && sandboxIsStrict(sandboxOptions)");
  });
});
