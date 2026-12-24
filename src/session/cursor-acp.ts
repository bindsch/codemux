/**
 * Cursor over ACP, for the session's permission channel
 * (acp-ask-driver.ts). Facts read in the installed Cursor CLI
 * 2026.12.23-045d656 (`3978.index.js` and `index.js` of the bundle); no
 * live session has run this yet, so the path is taken only when codemux's
 * environment sets CODEMUX_TRY_UNPROVEN=1 (src/unproven-carriers.ts).
 *
 * - `cursor-agent acp` is a hidden command, "Start the Cursor Agent as an
 *   ACP (Agent Client Protocol) server". It reads the program's global
 *   options (`--trust`, `--sandbox`).
 * - `initialize` names one auth method, `cursor_login`, "Authenticate
 *   using existing Cursor login credentials". `session/new` and
 *   `session/load` answer "not authenticated" until the client sends
 *   `authenticate` with that method (src/acp/cursor-acp-agent).
 * - Every approval goes to the client as `session/request_permission`
 *   (src/acp/acp-decision-provider.ts) with the options `allow-once`,
 *   `allow-always` and `reject-once`. A write or a delete has kind `edit`,
 *   a shell command `execute`, a web fetch `fetch`, a web search
 *   `search`, an MCP tool `other`, and a read approval `read` with the
 *   title "Read `<path>`". The request carries no `rawInput`.
 * - `session/new` mints the session id (`crypto.randomUUID()`), so an
 *   asking session's identity is Cursor's, not codemux's. `initialize`
 *   offers `loadSession` and no `session/resume`: a later turn reopens
 *   the session with `session/load`.
 * - The ACP store is `<config dir>/acp-sessions/<id>/store.db`
 *   (src/acp/acp-storage.ts). It is not the chat store `--resume` reads
 *   (`<config dir>/chats/<hash of the cwd>/<id>`), so a session started
 *   over ACP continues over ACP only, at `--auto low`.
 * - The model is the config option `model`; the modes are `agent`, `plan`
 *   and `ask`.
 */
import { cursorHomeAssignments } from "../cursor-hermetic.js";
import { cursorEffortModel } from "../cursor-effort.js";
import type { AcpAskAgent } from "./acp-ask-driver.js";
import { insideWorkingDirectory } from "./asking-rule.js";
import { acpPermissionSubject } from "./caller-permissions.js";
import { CURSOR_DRIVER_PROFILE } from "./cursor-driver.js";
import { CURSOR_SESSION_ID_PATTERN } from "./cursor-session.js";
import type { TurnAgentProfile } from "./turn-driver-types.js";

/** The auth method `initialize` names (2026.12.23): the stored Cursor login. */
export const CURSOR_ACP_AUTH_METHOD = "cursor_login";

/** The per-turn command of an asking turn: the ACP server, under the private home's assignments when the session has one. */
export function buildCursorAcpCommand(command: { hermeticHome?: string; sandboxed?: boolean }): string[] {
  const argv = [...(command.hermeticHome === undefined ? [] : cursorHomeAssignments(command.hermeticHome)), "cursor-agent", "--trust"];
  // The print turn's own rule: under scode Cursor's own sandbox is off (cursor-session.ts).
  if (command.sandboxed === true) argv.push("--sandbox", "disabled");
  argv.push("acp");
  return argv;
}

/** Whether a turn's command is the ACP server. */
export function cursorCommandAsks(argv: readonly string[]): boolean {
  return argv.at(-1) === "acp" && argv.includes("cursor-agent");
}

/** The path of a read approval, from its title "Read `<path>`"; null for every other request. */
export function cursorReadPath(toolCall: Record<string, unknown>): string | null {
  if (toolCall["kind"] !== "read" || typeof toolCall["title"] !== "string") return null;
  return /^Read `(.+)`$/s.exec(toolCall["title"])?.[1] ?? null;
}

export const CURSOR_ACP: AcpAskAgent = {
  label: "Cursor",
  idPattern: CURSOR_SESSION_ID_PATTERN,
  commandAsks: cursorCommandAsks,
  authenticate: CURSOR_ACP_AUTH_METHOD,
  configure: async (call, options) => {
    await call("session/set_mode", { modeId: "agent" });
    // The effort rides the model id, as on the print turn (src/cursor-effort.ts).
    const model = cursorEffortModel(options.model, options.effort);
    if (model !== undefined) await call("session/set_config_option", { configId: "model", value: model });
  },
  subject: (request) => acpPermissionSubject(request.toolCall),
  // The asking rule (asking-rule.ts): a read inside the working directory is not asked.
  unasked: (request, _calls, cwd) => {
    const path = cursorReadPath(request.toolCall);
    return path !== null && insideWorkingDirectory(path, cwd);
  },
};

const { parseTurnOutput: _whole, copyMove: _chatStoreMove, ...CURSOR_SHARED } = CURSOR_DRIVER_PROFILE;

/**
 * The profile of a session whose turns run over ACP. The identity is
 * deferred: `session/new` names the id. The session reports
 * `permissions: true`, which a print session of Cursor does not.
 */
export const CURSOR_ACP_DRIVER_PROFILE: TurnAgentProfile = {
  ...CURSOR_SHARED,
  capabilities: { ...CURSOR_DRIVER_PROFILE.capabilities, permissions: true },
  identity: "deferred",
  promptCarrier: "stdin",
  buildTurnCommand: (input) => buildCursorAcpCommand({
    ...(input.hermeticHome === null ? {} : { hermeticHome: input.hermeticHome }),
    ...(input.sandboxed === true ? { sandboxed: true } : {}),
  }),
  // The ACP driver reads the frames itself; this selects the engine's stream verdict, which uses the turn's own usage and error.
  parseStreamLine: () => ({ kind: "unknown" }),
};
