/** The working-directory move of this process's one resumed session, set
 * once by the resume phase (src/session/cli-resume.ts) when the caller
 * typed `--rebind-cwd` and the recorded directory differs from this
 * command's. `from` is the recorded directory, `to` this command's; both
 * null on every other session. No imports, so the protocol builder and
 * the drivers can read it without a cycle. */
export const CWD_REBIND: { from: string | null; to: string | null } = { from: null, to: null };

/** Harnesses whose own resume keeps the creation directory and that move
 * a session only as a copy (src/session/turn-driver-move.ts): one the
 * harness makes under a new id of its own (Goose, Gemini), or one codemux
 * writes in the new directory's store: under the same id (Qwen, Cursor),
 * or under a new id (Kimi). */
export const COPY_MOVE_AGENTS: ReadonlySet<string> = new Set(["goose", "gemini", "qwen", "kimi", "cursor"]);

/** Harnesses whose move is made by a later step of their own, which can
 * fail or never run: the copy-move ones, and Pi, whose first turn in the
 * new directory forks the old directory's session file
 * (src/session/pi-rebind.ts). For these the resume claim keeps the
 * directory the harness's session is in until the driver records the move. */
export const PENDING_MOVE_AGENTS: ReadonlySet<string> = new Set([...COPY_MOVE_AGENTS, "pi"]);

/** Harnesses with an entry in the native-session file
 * (src/session/registry/native-ids.ts): the pending-move ones, and Droid,
 * whose resumed turn without a Factory login is a fork under a new id
 * (src/session/droid-driver.ts). Only these read that file. */
export const NATIVE_ID_AGENTS: ReadonlySet<string> = new Set([...PENDING_MOVE_AGENTS, "droid"]);

/** The resumed session's native identity, set with CWD_REBIND from the
 * record the resume claim judged: `id` is the harness's own id when a
 * past move changed it (null: the codemux id still names it), `movePending`
 * a move the record carries that the harness has not made yet, and `cwd`
 * the directory the harness's session is in while that move is pending
 * (null or absent otherwise). */
export const NATIVE_SESSION: { id: string | null; movePending: boolean; cwd?: string | null } = { id: null, movePending: false, cwd: null };
