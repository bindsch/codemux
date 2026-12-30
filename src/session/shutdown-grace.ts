/** The session's shutdown time bounds, split from process.ts at the
 * 500-line cap; process.ts re-exports the grace. */

/** Default grace for the harness to persist before the tree is killed. */
// Claude Code 2.1.317 can linger after shutdown; allow 30 s before SIGTERM.
export const DEFAULT_SHUTDOWN_GRACE_MS = 30_000;

// After the end path's SIGKILL, how much longer to keep reading stdout
// before abandoning it: an orphan no signal can reach (reparented before
// any snapshot) may hold it open forever; settled must still resolve.
export const PIPE_GIVE_UP_MS = 1_000;

