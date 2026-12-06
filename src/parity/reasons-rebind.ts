import type { AgentId } from "../types.js";
import { limitation, supported, type FeatureState } from "./features.js";

const TEST = "tests/session-rebind-cwd.test.ts";
const REFUSAL = "--rebind-cwd cannot move a";
const asIs = (note: string): FeatureState => supported(TEST, note);

/** `session --resume <id> --rebind-cwd`: whether the harness's own resume
 * opens a session from a directory other than the one it was created in.
 * Codemux never rewrites a native session store to make a move work, so a
 * harness whose resume is bound to the creation directory is a limitation
 * with the harness's own code as evidence (read 2026-12-03). */
export const REBIND_CWD: Readonly<Record<AgentId, FeatureState>> = {
  claude: asIs("--resume finds <id>.jsonl by a scan of every projects/ directory; tools run in the process directory."),
  zai: asIs("The Claude Code CLI: --resume finds <id>.jsonl by a scan of every projects/ directory."),
  codex: asIs("Threads are stored by date and id; thread/resume carries the new cwd."),
  copilot: asIs("Sessions are stored under session-state/<id>; both resume paths pass the working directory."),
  aider: asIs("Codemux owns the history file and passes its absolute path on every turn."),
  openhands: asIs("Conversations are stored by id; a resume replaces the stored workspace with the current one."),
  opencode: asIs("One database holds every session; --session looks the id up without a directory filter."),
  agy: asIs("Conversations are stored flat as conversations/<id>.db."),
  droid: asIs("Session lookup scans every sessions/ directory; every resumed turn names the session directory with --cwd, so droid never restores an older one."),
  cline: asIs("session/load looks the id up and runs in the cwd of the request. The moving resume reads usage from the creation directory's history row; later resumes report unknown usage."),
  cursor: limitation(
    "cursor-agent opens a resumed chat only from chats/<md5 of the current directory>/<id>; a resume from another directory starts an empty conversation under the same id without an error.",
    "2026-12-03: cursor-agent 2026.12.02-5c6ebdc 9125.index.js offset 742827 case\"resume\": dt=Ve.cwd?wk(Ve.cwd):r7(), mt=join(dt,ut), gt=join(mt,\"store.db\"); 9545.index.js offset 9829 tryResetFromDb returns an empty conversation when the store has no latestRootBlobId.",
    REFUSAL, TEST),
  gemini: limitation(
    "Gemini CLI resolves a session id only among the chats of the current directory's project; it has no lookup across projects.",
    "2026-12-03: gemini 0.60.0 chunk-OCLZG6C5.js:10059-10112 SessionSelector reads path.join(this.storage.getProjectTempDir(), \"chats\") only and a miss throws SessionError.invalidSessionIdentifier; gemini-LUNNHKPJ.js:16097-16105 loadSession builds the config from the request cwd.",
    REFUSAL, TEST),
  qwen: limitation(
    "Qwen Code reads a session only from the current directory's project and requires the recorded cwd to hash to the current project.",
    "2026-12-03: qwen 0.24.0 chunk-SNPYTKXI.js:37702-37716 loadSessionFromState reads getSessionFilePath(sessionId) in the current project and requires sessionBelongsToCurrentProject(firstRecord.sessionId, firstRecord.cwd) (:36132-36149, getProjectHash(recordCwd) === this.projectHash); chunk-HWKWZSZY.js:48505 a miss exits 1 with \"No saved session found with ID\".",
    REFUSAL, TEST),
  pi: limitation(
    "pi looks a --session-id up only among the sessions of the current directory and creates an empty session under the same id on a miss; an opened session runs its tools in the stored directory.",
    "2026-12-03: pi-coding-agent 0.85.1 main.js:186-190,338-345 findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir), else \"No project session found with id ...; creating a new session with that id\"; core/session-manager.js:1234 cwd = getSessionHeaderCwd(header); main.js:536-548 a missing stored directory exits 1.",
    REFUSAL, TEST),
  kimi: limitation(
    "Kimi Code refuses to resume a session from a directory other than the one it was created in.",
    "2026-12-03: kimi 2.7.2 resolveNativeSession (after bundle offset 115950268): if (target.cwd !== void 0 && resolve(target.cwd) !== resolve(workDir)) throw new Error(`Session \"${opts.session}\" was created under a different directory.`); doResume returns undefined when summary.workspaceId !== this.workspaceId.",
    REFUSAL, TEST),
  goose: limitation(
    "goose run --resume keeps the session's stored working directory: tools run there, and the command has no option that changes it.",
    "2026-12-03: goose 1.50.1 crates/goose-cli/src/session/builder.rs:506-571 handle_resumed_session_workdir only warns \"Working directory differs from session\" in non-interactive mode and never updates the row; crates/goose/src/agents/platform_extensions/developer/shell.rs:734-735 command.current_dir(session.working_dir).",
    REFUSAL, TEST),
};
