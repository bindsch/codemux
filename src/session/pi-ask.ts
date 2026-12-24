/**
 * The permission channel of a pi session.
 *
 * Pi has no permission prompt of its own; its documentation names the
 * mechanism instead (the extensions guide in the pi package, "Permission
 * gates"): an extension's `tool_call` handler runs before every tool call
 * and may block it, and `ctx.ui.confirm()` asks the user. In RPC mode,
 * which every session turn runs in, that dialog is an
 * `extension_ui_request` line on stdout that waits for an
 * `extension_ui_response` on stdin (the RPC guide in the pi package,
 * "Extension UI Protocol").
 *
 * Codemux writes one extension that asks through that dialog and bridges
 * it to `permission_request` and `permission_decision`
 * (caller-permissions.ts). The rule is the one of every session
 * (asking-rule.ts): at `low` the caller is asked before every tool call
 * that writes, executes or reaches the network.
 *
 * - `low` allows pi's four reading tools by itself (read, grep, find,
 *   ls); the turn offers pi's whole tool set, and every other call asks
 *   the caller: edit, write, the shell tools, and the tools of the
 *   Playwright extension, which reach the network.
 * - `read-only` never grants, so it keeps its tool list and asks nothing.
 * - `medium` and `high` allow every tool, so nothing asks.
 *
 * A turn whose extension did not load would run every tool unasked. The
 * extension registers a command, and the driver sends the prompt only
 * after `get_commands` names it (pi-rpc-driver.ts).
 */
import { PI_DENY_REASON } from "./pi-deny.js";

export const PI_ASK_EXTENSION_NAME = "codemux-ask.js";
/** The command the extension registers, and the title of its dialogs. */
export const PI_ASK_MARK = "codemux-permission";
/** What an asking turn runs unasked: pi's reading tools, the tool list of `read-only`. Every other tool asks, the Playwright extension's too. */
export const PI_UNASKED_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/** The extension source: plain JavaScript, no imports. */
export function piAskExtension(): string {
  const rule = `${JSON.stringify(PI_UNASKED_TOOLS)}.includes(name)`;
  return `// Written by codemux. Asks the session's caller before every tool call that is not one of pi's reading tools.
export default function (pi) {
  const allowed = (name) => ${rule};
  pi.registerCommand(${JSON.stringify(PI_ASK_MARK)}, { description: "codemux asks the caller before a tool call", handler: async () => {} });
  pi.on("tool_call", async (event, ctx) => {
    if (allowed(event.toolName)) return;
    let ok = false;
    try { ok = (await ctx.ui.confirm(${JSON.stringify(PI_ASK_MARK)}, JSON.stringify({ tool: event.toolName, input: event.input }))) === true; } catch { ok = false; }
    if (!ok) return { block: true, reason: ${JSON.stringify(PI_DENY_REASON)} };
  });
}
`;
}

/** Whether a turn's command loads the extension. */
export function piCommandAsks(argv: readonly string[]): boolean {
  return argv.some((arg, index) => argv[index - 1] === "--extension" && arg.endsWith(`/${PI_ASK_EXTENSION_NAME}`));
}

export type PiUiRequest =
  /** The extension's question about one tool call. */
  | { kind: "ask"; id: string; tool: string; input: Record<string, unknown> }
  /** Another dialog, which nothing here can answer: it is canceled. */
  | { kind: "dialog"; id: string }
  /** A notification or a status line: no answer is expected. */
  | { kind: "notice" };

/** Reads one `extension_ui_request` line. */
export function parsePiUiRequest(event: Record<string, unknown>): PiUiRequest | null {
  if (event["type"] !== "extension_ui_request") return null;
  const id = event["id"], method = event["method"];
  if (typeof id !== "string" || !["select", "confirm", "input", "editor"].includes(method as string)) return { kind: "notice" };
  if (method !== "confirm" || event["title"] !== PI_ASK_MARK || typeof event["message"] !== "string") return { kind: "dialog", id };
  try {
    const asked = JSON.parse(event["message"]) as { tool?: unknown; input?: unknown };
    if (typeof asked.tool !== "string" || asked.tool === "") return { kind: "dialog", id };
    const input = typeof asked.input === "object" && asked.input !== null && !Array.isArray(asked.input) ? asked.input as Record<string, unknown> : {};
    return { kind: "ask", id, tool: asked.tool, input };
  } catch { return { kind: "dialog", id }; }
}

/** The answer to a dialog: the caller's choice, or a cancellation. */
export function piUiResponse(id: string, choice: "allow" | "deny" | "cancel"): string {
  return `${JSON.stringify({ type: "extension_ui_response", id, ...(choice === "cancel" ? { cancelled: true } : { confirmed: choice === "allow" }) })}\n`; // allow-british: pi's own field name
}

/** Whether a `get_commands` response names the extension's command. */
export function piCommandsNameAsk(data: unknown): boolean {
  const commands = (data as { commands?: unknown } | null | undefined)?.commands;
  return Array.isArray(commands) && commands.some((entry) => (entry as { name?: unknown } | null)?.name === PI_ASK_MARK && (entry as { source?: unknown }).source === "extension");
}
