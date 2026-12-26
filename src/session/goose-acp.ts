/**
 * Goose over ACP, for the session's permission channel (acp-ask-driver.ts).
 *
 * Goose 1.50.1 serves ACP on stdio with `goose acp` (its `--help`: "Run
 * goose as an ACP agent server on stdio"). In ACP its approval mode asks
 * the client before a tool call (`session/request_permission`); in `goose
 * run`, which every other turn uses, the same mode has nobody to ask.
 * GOOSE_MODE, GOOSE_MODEL and the provider variables reach the server
 * through the turn's environment exactly as they reach `goose run`.
 *
 * Usage on Goose's own login is read from its session store
 * (`sessions/sessions.db`, table `sessions`, the `accumulated_*` columns,
 * 1.50.1), as the difference between the reading before the turn's
 * process starts and the one after it exits. On a provider override the
 * session meter's sum is used instead.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loginHome } from "../harness-health.js";
import { gooseDataDir } from "../harness-state-roots.js";
import { buildPlaywrightSandboxMcp } from "../mcp.js";
import { emptyUsage } from "../result-envelope.js";
import { reportedTokenCount, safeTokenSum } from "../result-envelope/common.js";
import type { ResultUsageBlock } from "../types.js";
import type { AcpAskAgent } from "./acp-ask-driver.js";
import { insideWorkingDirectory } from "./asking-rule.js";
import { acpPermissionSubject } from "./caller-permissions.js";
import { GOOSE_DRIVER_PROFILE } from "./goose-driver.js";
import { GOOSE_SESSION_ID_PATTERN, gooseCommandAsks } from "./goose-session.js";
import { isCallerHarnessHome } from "./harness-home.js";
import type { TurnAgentDriverOptions, TurnAgentProfile } from "./turn-driver-types.js";

const { parseTurnOutput: _whole, interruptedSessionId: _banner, ...GOOSE_SHARED } = GOOSE_DRIVER_PROFILE;

/** The profile of a session whose turns run over ACP: the same command builder, which names the ACP server for such a session. */
export const GOOSE_ACP_DRIVER_PROFILE: TurnAgentProfile = {
  ...GOOSE_SHARED,
  promptCarrier: "stdin",
  // The ACP driver reads the frames itself; this selects the engine's stream verdict, which uses the turn's own usage and error.
  parseStreamLine: () => ({ kind: "unknown" }),
};

/** One session's accumulated token counts in Goose's store, or null when the store names none. */
export function readGooseStoreUsage(dataDir: string, sessionId: string): ResultUsageBlock | null {
  const path = join(dataDir, "sessions", "sessions.db");
  if (!existsSync(path)) return null;
  let database: Database | null = null;
  try {
    database = new Database(path, { readonly: true });
    const row = database.query("SELECT accumulated_input_tokens AS input, accumulated_output_tokens AS output, accumulated_total_tokens AS total, " +
      "accumulated_cache_read_tokens AS cache_read, accumulated_cache_write_tokens AS cache_write FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | null;
    if (row === null) return null;
    const read = reportedTokenCount(row.cache_read), write = reportedTokenCount(row.cache_write), input = reportedTokenCount(row.input);
    const cached = read !== null && write !== null ? safeTokenSum(read, write) : read ?? write;
    return { ...emptyUsage(),
      // Goose counts cache reads inside its input (the OpenAI-compatible semantics, src/result-envelope/goose.ts).
      input_tokens: input !== null && read !== null && input >= read ? input - read : input,
      output_tokens: reportedTokenCount(row.output), cached_input_tokens: cached, total_tokens: reportedTokenCount(row.total) };
  } catch { return null; }
  finally { try { database?.close(); } catch { /* read-only handle */ } }
}

const FIELDS = ["input_tokens", "output_tokens", "cached_input_tokens", "total_tokens"] as const;

/** What one turn added to the store's counts. A count the store did not name on both sides, or that went down, is unknown. */
export function gooseTurnUsage(before: ResultUsageBlock | null, after: ResultUsageBlock | null): ResultUsageBlock {
  const usage = emptyUsage();
  if (after === null) return usage;
  for (const field of FIELDS) {
    const now = after[field], was = before === null ? 0 : before[field] ?? 0;
    usage[field] = now === null || now < was ? null : now - was;
  }
  return usage;
}

function gooseStoreDir(options: TurnAgentDriverOptions): string | null {
  if (isCallerHarnessHome(options.privateHome)) return null;
  if (options.hermetic && options.privateHome !== null) return join(options.privateHome.dir, "data");
  return gooseDataDir({ GOOSE_PATH_ROOT: process.env.GOOSE_PATH_ROOT, XDG_DATA_HOME: process.env.XDG_DATA_HOME }, loginHome(process.env));
}

/**
 * The Playwright server of a session with `--enable-playwright-mcp`, as
 * the stdio entry ACP's `mcpServers` takes. `goose acp` has no
 * `--with-extension` (its `--help`, 1.50.1), the carrier of `goose run`;
 * the command and its arguments are the same ones (src/mcp.ts), below
 * `medium` codemux's tool filter in front of the server.
 */
export function goosePlaywrightMcpServers(options: Pick<TurnAgentDriverOptions, "playwrightMcp" | "autonomy" | "cwd">, pathEnv: string = process.env.PATH ?? ""): Record<string, unknown>[] {
  if (options.playwrightMcp !== true) return [];
  const built = buildPlaywrightSandboxMcp(true, { enabled: true, autonomy: options.autonomy, pathEnv, forbiddenRoot: options.cwd });
  const config = JSON.parse(built.args[1]!) as { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
  return Object.entries(config.mcpServers).map(([name, server]) => ({ name, command: server.command, args: server.args,
    env: Object.entries(server.env ?? {}).map(([key, value]) => ({ name: key, value })) }));
}

export const GOOSE_ACP: AcpAskAgent = {
  label: "Goose",
  mcpServers: (options) => goosePlaywrightMcpServers(options),
  idPattern: GOOSE_SESSION_ID_PATTERN,
  commandAsks: gooseCommandAsks,
  // A session keeps the mode of its last turn, and a turn at another level leaves another mode.
  configure: async (call) => { await call("session/set_mode", { modeId: "approve" }); },
  // Goose's request names every call's kind `other`. The call's announcement names the tool
  // (`_meta.goose.toolCall.toolName`, 1.50.1); `input` stays the call object of the request.
  subject: (request, calls) => {
    const subject = acpPermissionSubject(request.toolCall);
    const meta = calls.find((call) => call.id === request.toolCall["toolCallId"])?.update["_meta"] as { goose?: { toolCall?: { toolName?: unknown } } } | undefined;
    const named = meta?.goose?.toolCall?.toolName;
    return typeof named === "string" && named !== "" ? { tool: named, input: subject.input } : subject;
  },
  // Goose has no setting that leaves reads unasked: permission.yaml sits in the operator's config directory, and
  // smart_approve decides by a model call. Its one reading tool is the developer extension's `tree` (1.50.1); it reads
  // files through `shell`, which asks. A `tree` call that names no path asks (review a35).
  unasked: (request, calls, cwd) => {
    const meta = calls.find((call) => call.id === request.toolCall["toolCallId"])?.update["_meta"] as { goose?: { toolCall?: { toolName?: unknown; extensionName?: unknown } } } | undefined;
    const call = meta?.goose?.toolCall;
    const input = request.toolCall["rawInput"] as { path?: unknown } | null | undefined;
    return call?.extensionName === "developer" && call.toolName === "tree" && insideWorkingDirectory(input?.path, cwd);
  },
  readUsage: (sessionId, options) => {
    const directory = sessionId === null ? null : gooseStoreDir(options);
    return directory === null || sessionId === null ? null : readGooseStoreUsage(directory, sessionId);
  },
  turnUsage: gooseTurnUsage,
};
