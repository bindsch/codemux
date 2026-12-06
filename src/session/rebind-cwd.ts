// `--rebind-cwd`: the typed exception to the resume guard's rule that a
// session resumes only in the directory it was created in
// (src/session/registry/resume.ts). The caller moved the workspace and
// names the new tree on this command.
//
// Codemux never rewrites a harness's native session store to make a
// move work. A harness whose own resume opens a session from any
// directory is supported as it is. A harness whose resume is bound to
// the creation directory is refused here, before anything starts, with
// the stable token `session_path_bound` and the reason from the parity
// declaration (src/parity/reasons-rebind.ts).
import { PARITY } from "../parity/index.js";
import type { AgentId } from "../types.js";
import { usageError } from "./cli-usage.js";

export function assertRebindCwd(
  agentId: AgentId,
  options: { resume?: string; rebindCwd?: boolean; experimentProjectSettings?: boolean }
): void {
  if (options.rebindCwd !== true) return;
  // The private config directory of a project-settings session trusts the
  // creation directory only, and a resume reuses it unchanged
  // (src/claude-project-config.ts): in another directory the harness would
  // run with the repository's permission rules ignored and say nothing.
  if (options.experimentProjectSettings === true) {
    usageError("--rebind-cwd cannot be combined with --experiment-project-settings: " +
      "the session's private config trusts the creation directory only");
  }
  const state = PARITY[agentId]["session.rebind-cwd"];
  if (state.state !== "supported") {
    usageError(`--rebind-cwd cannot move a ${agentId} session (session_path_bound): ${state.reason}`);
  }
  if (options.resume === undefined) usageError("--rebind-cwd requires --resume");
}
