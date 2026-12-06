/** The working-directory move of this process's one resumed session, set
 * once by the resume phase (src/session/cli-resume.ts) when the caller
 * typed `--rebind-cwd` and the recorded directory differs from this
 * command's. `from` is the recorded directory, `to` this command's; both
 * null on every other session. No imports, so the protocol builder and
 * the drivers can read it without a cycle. */
export const CWD_REBIND: { from: string | null; to: string | null } = { from: null, to: null };
