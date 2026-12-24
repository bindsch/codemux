// The scode floor of a strict interactive launch on macOS.
import { compareVersions } from "../harness-compatibility.js";
import { StrictSandboxRefusalError } from "../sandbox-command.js";
import { scodeGatePlatform } from "./scode.js";

/** macOS only. Through scode 0.7.0 the strict profile refuses every
 * terminal control request, so a TUI cannot set raw mode and fails at
 * startup (setRawMode EPERM). 0.7.1 allows the requests on the launch's
 * own terminal. Linux strict never refused them. */
export const SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION = "0.7.1";

/** Refuse a strict interactive launch on macOS below the floor (exit 64),
 * before anything spawns. Build metadata does not order versions. */
export function assertStrictTuiScode(scodeVersion: string, platform: NodeJS.Platform = scodeGatePlatform.value): void {
  if (platform !== "darwin") return;
  if (compareVersions(scodeVersion.split("+")[0]!, SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION) >= 0) return;
  throw new StrictSandboxRefusalError(
    `tui --sandbox-strict on macOS requires scode ${SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION} or newer: ` +
    `scode ${scodeVersion} refuses terminal control requests under --strict, so no TUI can start. ` +
    "Update scode, or launch without --sandbox-strict.");
}
