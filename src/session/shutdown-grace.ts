/** The session's shutdown time bounds, split from process.ts at the
 * 500-line cap; process.ts re-exports the grace. */
import { internalBoundMs } from "../throttle.js";

/** Default grace for the harness to persist before the tree is killed. */
// Claude Code 2.1.317 can linger after shutdown; allow 30 s before SIGTERM.
export const DEFAULT_SHUTDOWN_GRACE_MS = 30_000;

/** The default in force, scaled when codemux itself runs throttled
 * (src/throttle.ts). A `--shutdown-grace` given is used as it is. */
export const defaultShutdownGraceMs = (): number => internalBoundMs(DEFAULT_SHUTDOWN_GRACE_MS);

// After the end path's SIGKILL, how much longer to keep reading stdout
// before abandoning it: an orphan no signal can reach (reparented before
// any snapshot) may hold it open forever; settled must still resolve.
const PIPE_GIVE_UP_MS = 1_000;

export const sessionPipeGiveUpMs = (): number => internalBoundMs(PIPE_GIVE_UP_MS);
