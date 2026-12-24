/**
 * Tool calls a harness denied during a headless run.
 *
 * A harness that rejects a tool call tells the model, and the model goes
 * on: Cursor rejected WebFetch at read-only and then answered from memory,
 * in the voice of an answer that had read the page (2026-12-24). The answer
 * text therefore proves nothing. The run's own stream does: this module
 * reads it with the `--events-out` classifier (src/events-out-classify.ts)
 * and lists every tool call whose result is a denial. The list goes to the
 * `--result-json` envelope as `codemux.denied_tool_calls` and to stderr in
 * one line, so a caller can report "web access denied" from data.
 *
 * A denial is a decision of the harness's permission layer, not a tool
 * that ran and failed: a shell command that printed "Permission denied" is
 * not one. Each harness's shape is read from its stream:
 * - Cursor: the completed tool call's result has a `rejected` member
 *   (`{"rejected":{"reason":"User Rejected"}}`, cursor-agent 2026.12.23,
 *   live 2026-12-24) or a member whose name ends in `PermissionDenied`.
 * - Claude Code (claude, zai): the result line's `permission_denials`
 *   list, and a failed tool result whose text is the permission layer's.
 * - Copilot: a failed tool result that says "Permission denied and could
 *   not request permission from user" or "Plan mode does not permit"
 *   (live against a stand-in provider, 2026-12-24).
 * - Every other harness whose stream carries tool events: a failed tool
 *   result whose text is one of the permission phrases below. These
 *   shapes are not confirmed by a live denial.
 * A harness whose headless stream carries no tool events (the list is in
 * the `run.events-out.tool-events` parity cell) reports nothing here.
 */
import { appendDiagnostic, envelopePastCaptureBound } from "./result-envelope/common.js";
import { lineClassifier } from "./events-out-classify.js";
import { enforceNonEmptyResult } from "./result-empty.js";
import type { AgentId, RunRequest, RunResult } from "./types.js";

export interface DeniedToolCall {
  /** The tool's name as the harness's stream spells it; null when the stream named none. */
  name: string | null;
  call_id: string | null;
  /** The harness's own words for the denial, shortened. */
  reason: string;
  /** True for a web fetch or web search tool. */
  web: boolean;
}

const REASON_LIMIT = 200;
/** No more entries than this are listed; the stderr line gives the full count. */
export const DENIED_TOOL_CALLS_LIMIT = 50;

/** Web fetch and search tools, by the names the harnesses use: WebFetch,
 * WebSearch, web_fetch, webFetchToolCall, FetchURL, google_web_search,
 * webfetch, websearch, fetch_web_content. */
const WEB_TOOL = /web[-_ ]?(fetch|search)|fetch[-_ ]?(url|web)|google[-_ ]?web|^fetch$|^search[-_ ]?web$/i;

/** The permission layer's phrases in a failed tool result. Each is a
 * sentence a harness writes when it refuses a call, not an error of the
 * tool itself. */
const DENIAL_TEXT = new RegExp([
  "user rejected", "rejected by (the )?user", "user denied", "denied by (the )?user", "permission (was |has been )?denied by",
  "requested permissions? to use", "haven't granted it yet", "permission to use \\S+ has been denied",
  "requires approval", "approval (was )?(denied|required|rejected)", "not allowed in (plan|read-only) mode",
  "tool call (was )?(rejected|denied)", "tool (use|execution) (was )?(rejected|denied)", "blocked by (the )?(permission|policy)",
  "denied by (a )?(permission|policy|rule)", "permission denied: the", "the user doesn't want to proceed",
  // Copilot (live against a stand-in provider, 2026-12-24): a call nobody could approve, and a change in plan mode.
  "could not request permission from user", "plan mode does not permit",
].join("|"), "i");

type Wire = Record<string, unknown>;
const record = (value: unknown): Wire | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Wire : null;

function flat(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

function shortened(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > REASON_LIMIT ? `${one.slice(0, REASON_LIMIT)}...` : one;
}

/** Cursor's result member that names a denial, with its reason. */
function cursorDenial(output: unknown): string | null {
  const result = record(output);
  if (result === null) return null;
  const key = Object.keys(result).find((name) => name === "rejected" || /permissionDenied$/i.test(name));
  if (key === undefined) return null;
  const detail = record(result[key]);
  const reason = typeof detail?.["reason"] === "string" ? detail["reason"] : typeof detail?.["error"] === "string" ? detail["error"] : flat(result[key]);
  return reason === "" ? key : `${key}: ${reason}`;
}

/** The reason a failed tool result is a denial, or null when the tool ran and failed. */
export function denialReason(agent: AgentId, output: unknown, isError: boolean | undefined): string | null {
  if (agent === "cursor") return cursorDenial(output);
  if (isError !== true) return null;
  const text = flat(output);
  return DENIAL_TEXT.test(text) ? text : null;
}

/** Whether a tool name is a web fetch or web search tool. */
export function isWebToolName(name: string | null): boolean {
  return name !== null && WEB_TOOL.test(name);
}

/**
 * The denied tool calls of one run, from the harness's own stdout stream,
 * in stream order, one entry per call.
 */
export function deniedToolCalls(agent: AgentId, stdout: string): DeniedToolCall[] {
  const classify = lineClassifier(agent);
  const names = new Map<string, string>();
  const found = new Map<string, DeniedToolCall>();
  let anonymous = 0;
  const add = (name: string | null, callId: string | null, reason: string): void => {
    const key = callId ?? `anonymous-${anonymous++}`;
    if (found.has(key)) return;
    found.set(key, { name, call_id: callId, reason: shortened(reason), web: isWebToolName(name) });
  };
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: Wire | null = null;
    try { parsed = record(JSON.parse(line)); } catch { /* a line that is not JSON has no tool event */ }
    if (parsed === null) continue;
    let facts;
    try { facts = classify(line, parsed); } catch { continue; }
    for (const fact of facts) {
      if (fact.type === "tool_call" && fact.call_id !== undefined && fact.name !== undefined) names.set(fact.call_id, fact.name);
      if (fact.type !== "tool_result") continue;
      const reason = denialReason(agent, fact.output, fact.is_error);
      if (reason === null) continue;
      add(fact.name ?? (fact.call_id === undefined ? null : names.get(fact.call_id) ?? null), fact.call_id ?? null, reason);
    }
    // Claude Code names its denials on the result line as well, which also
    // covers a call whose result frame the stream did not carry.
    if ((agent === "claude" || agent === "zai") && parsed["type"] === "result" && Array.isArray(parsed["permission_denials"])) {
      for (const entry of parsed["permission_denials"] as unknown[]) {
        const denial = record(entry);
        if (denial === null) continue;
        const name = typeof denial["tool_name"] === "string" ? denial["tool_name"] : null;
        add(name, typeof denial["tool_use_id"] === "string" ? denial["tool_use_id"] : null, "the permission layer denied the call (permission_denials)");
      }
    }
  }
  return [...found.values()];
}

/** The one stderr line of a run with denied tool calls. */
export function deniedToolCallsLine(agent: string, denied: readonly DeniedToolCall[]): string {
  const names = [...new Set(denied.map((call) => call.name ?? "unnamed tool"))];
  const web = denied.some((call) => call.web);
  return `codemux: ${agent} denied ${denied.length} tool call${denied.length === 1 ? "" : "s"} (${names.join(", ")})` +
    (web ? "; web access was denied, so the answer does not come from a fetched page or a search result" : "");
}

/**
 * Adds the denied tool calls to a finished run: one line on stderr, and
 * `codemux.denied_tool_calls` on a `--result-json` envelope. A run without
 * a denial is returned unchanged, so the field is present only when a call
 * was denied. `rawStdout` is the harness's stream, before the adapter
 * turned it into the envelope or the answer.
 */
export function withToolDenials(result: RunResult, request: RunRequest, rawStdout: string): RunResult {
  let denied: DeniedToolCall[];
  try { denied = deniedToolCalls(request.agent, rawStdout); } catch { return result; }
  if (denied.length === 0) return result;
  const stderr = appendDiagnostic(result.stderr, deniedToolCallsLine(request.agent, denied));
  if (request.resultJson !== true) return { ...result, stderr };
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return { ...result, stderr }; }
  const block = record(record(parsed)?.["codemux"]);
  if (block === null) return { ...result, stderr };
  block["denied_tool_calls"] = denied.slice(0, DENIED_TOOL_CALLS_LIMIT);
  const stdout = `${JSON.stringify(parsed)}\n`;
  return envelopePastCaptureBound(stdout) ? { ...result, stderr } : { ...result, stdout, stderr };
}

/**
 * The two answer steps every launch runs on a processed result: the
 * empty-answer rule (src/result-empty.ts), then the denied tool calls of
 * the raw stream.
 */
export function settleAnswer(processed: RunResult, request: RunRequest, raw: Pick<RunResult, "exitCode" | "stdout">): RunResult {
  return withToolDenials(enforceNonEmptyResult(processed, request, raw.exitCode), request, raw.stdout);
}
