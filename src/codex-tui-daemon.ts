/**
 * Codex's shared background server and the interactive TUI.
 *
 * From 0.172.0 (first seen; `codex features list`: daemon_auto_start,
 * stable, true) the TUI starts, or attaches to, one app-server daemon per
 * Codex home. A codemux launch must not use it:
 *  - under the macOS sandbox the TUI exits before its first frame:
 *    "failed to record pid-managed app-server process N startup: failed to
 *    invoke ps for pid-managed app server: Operation not permitted" (the
 *    sandbox denies the set-uid /bin/ps);
 *  - a daemon the operator started outside the sandbox would run a sandboxed
 *    TUI's tools outside the boundary, and a daemon started inside would
 *    outlive the launch.
 * `--no-daemon` ("Run without the shared background server, even if it is
 * already running") is Codex's own switch, and the one its error names.
 *
 * Placement: an option of the interactive entry, right after `codex`.
 * At 0.172.0 `codex --help`, `codex resume --help` and `codex fork --help`
 * list it; `codex exec --help` and `codex review --help` do not. The TUI
 * builder is the only interactive Codex command codemux builds: runs use
 * `codex exec`, and sessions start their own `codex app-server`.
 *
 * The flag follows the installed version. Upstream's
 * codex-rs/tui/src/cli.rs defines `no_daemon` from the rust-v0.156.0 tag
 * on (read 2026-12-11; absent at rust-v0.155.0), and an older Codex
 * refuses it as an unknown argument. `codemux tui` hands the version its
 * harness gate probed to the adapter (CodexPolicy.tuiHarnessVersion)
 * before it builds the command, for sandboxed and unsandboxed launches
 * and for `--print-sandbox`; `check --tui` launches `codemux tui`. A
 * version below 0.156.0 gets no flag. An unknown or unparseable version
 * (`verify`, which probes nothing) keeps the flag: the release that
 * needs it has it. Run live on 0.172.0 only.
 */
import { compareVersions, parseVersionParts } from "./harness-compatibility.js";

/** The first Codex release whose TUI accepts `--no-daemon`. */
export const CODEX_NO_DAEMON_FLOOR = "0.156.0";

export function codexTuiDaemonArgs(version?: string | null): string[] {
  if (version && parseVersionParts(version) !== null && compareVersions(version, CODEX_NO_DAEMON_FLOOR) < 0) return [];
  return ["--no-daemon"];
}
