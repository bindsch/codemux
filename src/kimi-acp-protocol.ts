import { MAX_ARGV_PROMPT_BYTES } from "./process-runner.js";
import type { RunRequest } from "./types.js";

/**
 * The pure half of the Kimi ACP prompt carrier: when it applies and the
 * JSON-RPC messages it sends. The dialect is the one
 * `kimi acp` serves (Kimi Code's acp-server package, read from source):
 * newline-delimited JSON-RPC 2.0 over stdio with no banner; `initialize`,
 * `session/new`, `session/set_mode`, the `session/set_model` extension,
 * `session/prompt`, `session/update` notifications, and the reverse
 * request `session/request_permission`.
 */

export const KIMI_ACP_PROTOCOL_VERSION = 1;
/** The ACP mode whose permission setting is `auto`, the one print mode forces. */
export const KIMI_ACP_MODE = "auto";
export const KIMI_ACP_APPROVE_ONCE = "approve_once";
export const KIMI_ACP_AUTH_REQUIRED = -32000;
export const KIMI_ACP_CANCELED = "cancelled"; // allow-british: the ACP wire value

function oversized(prompt: string): boolean {
  return Buffer.byteLength(prompt, "utf8") > MAX_ARGV_PROMPT_BYTES && !prompt.includes("\0");
}

/** Which prompts ride ACP in place of print mode's argv:
 * - one that came from a file or from stdin (`-f`), at any size, so its
 *   text never appears in a process listing;
 * - one over the argv bound, wherever it came from.
 * A `-p` prompt within the bound keeps print mode: its text is already
 * in codemux's own argv. A NUL byte is refused for every harness before
 * this is asked (validation.ts). The carrier reproduces print mode's run
 * loop from outside (kimi-acp-home.ts, kimi-acp-settle.ts, kimi-cron.ts).
 *
 * An experiment run is carried the same way: its sink drives the carrier
 * and reads the evidence from the ACP updates (experiment-kimi-acp.ts).
 * The one exception is the control probe of `check --experiment-mcp`,
 * which is not hermetic: it runs in a planted scratch home with codemux's
 * own constant prompt, never a caller's, and keeps print mode. */
export function kimiAcpCarries(request: RunRequest): boolean {
  if (request.experimentMcp && !request.hermetic) return false;
  return (request.promptOffArgv === true && !request.prompt.includes("\0")) || oversized(request.prompt);
}

/** Kimi's ACP server reads a leading `/name` as a slash command before any
 * model turn (its parseSlashInput: a leading `/`, a non-empty name up to
 * the first space, no second `/` in the name; session.ts reads only the
 * first block, leadingText); print mode sends the same text to the
 * model. A path such as `/srv/notes.md` is not a command. */
export function kimiAcpSlashCommand(prompt: string): boolean {
  if (!prompt.startsWith("/")) return false;
  const rest = prompt.slice(1).trim();
  if (rest.length === 0) return false;
  const space = rest.indexOf(" ");
  return !(space === -1 ? rest : rest.slice(0, space)).includes("/");
}

/** The prompt as ACP content blocks. A prompt the server would read as a
 * slash command is split after its `/`: a first block of `/` alone is no
 * command (parseSlashInput returns null for an empty name), so both
 * blocks reach the model as adjacent text parts, in order, with no byte
 * added or removed. */
export function kimiAcpPromptBlocks(prompt: string): { type: "text"; text: string }[] {
  const texts = kimiAcpSlashCommand(prompt) ? ["/", prompt.slice(1)] : [prompt];
  return texts.map((text) => ({ type: "text", text }));
}

export type KimiAcpMessage = Record<string, unknown>;

export function kimiAcpRequest(id: number, method: string, params: KimiAcpMessage): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
}

/** No file, terminal or elicitation capability: the agent uses its own
 * tools, inside whatever sandbox the launch put around the process. */
export function kimiAcpInitialize(id: number): string {
  return kimiAcpRequest(id, "initialize", {
    protocolVersion: KIMI_ACP_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "codemux", version: "1" },
  });
}

/** The reply to `session/request_permission`. Print mode approves every
 * tool call the user's deny rules allow (permission mode auto, no
 * dangerous-command prompt), so the carrier approves once when the
 * request offers the canonical option. Any other request (a plan
 * review) gets what a non-interactive run gives an approval nobody can
 * answer, a denial: the option of kind `reject_once` when one is
 * offered, else the canceled outcome. */
export function kimiAcpPermissionReply(id: unknown, params: unknown): string {
  const raw = (params as { options?: unknown } | null)?.options;
  const options = (Array.isArray(raw) ? raw : []) as ({ optionId?: unknown; kind?: unknown } | null)[];
  const chosen = options.find((option) => option?.optionId === KIMI_ACP_APPROVE_ONCE)
    ?? options.find((option) => option?.kind === "reject_once" && typeof option.optionId === "string");
  const outcome = chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: KIMI_ACP_CANCELED };
  return JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } }) + "\n";
}

export function kimiAcpErrorText(error: unknown): string {
  const record = (error ?? {}) as { code?: unknown; message?: unknown };
  const message = typeof record.message === "string" && record.message ? record.message : "no message";
  return record.code === KIMI_ACP_AUTH_REQUIRED
    ? `kimi acp requires a login (run 'kimi login'): ${message}`
    : `kimi acp request failed (${String(record.code)}): ${message}`;
}
