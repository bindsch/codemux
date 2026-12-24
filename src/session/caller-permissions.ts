// The caller's side of a harness permission request, for the drivers whose
// harness asks over its own wire and waits for an answer (ACP
// `session/request_permission` on Gemini and Cline). The driver hands each
// native request to `ask`, which emits `permission_request` and resolves
// when the caller answers with `permission_decision`, when
// `--permission-timeout` runs out, or when the turn ends.
//
// The rules are the Claude and Codex drivers' (docs/sessions.md):
//
// - `--permission-policy deny` answers at once: `permission_request`, then
//   `permission_denied`. Nothing becomes pending.
// - A caller `allow` cannot exceed the launch autonomy. These harnesses
//   ask only where their own approval mode leaves the question open; a
//   read-only session never grants one: the allow is answered to the
//   harness as a deny and the caller's line is rejected with
//   `autonomy_escalation`.
// - The native answer is one of the request's own options, so a decision
//   carries no replacement arguments and no denial text: `updated_input`
//   and `message` are rejected as `unsupported`, as on Codex.
// - Timeout, interrupt, turn end and shutdown deny what is pending
//   (`permission_resolved` with `timeout` or `superseded`).
import type { AutonomyLevel } from "../types.js";
import { buildEvent, buildPermissionDenied, buildPermissionResolved, type InputMessage, type InputRejectionReason } from "./protocol.js";

export type PermissionChoice = "allow" | "deny";
/** `--permission-timeout`'s default (cli-request.ts). */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;
/** More native requests than this pending at once are denied without asking. */
export const MAX_PENDING_CALLER_PERMISSIONS = 32;

export interface CallerPermissionHost {
  /** Writes one event line built with the given sequence number and session id. */
  emit(build: (seq: number, sessionId: string) => string): void;
  /** Acknowledges one caller line. */
  ack(inputSeq: number, ok: boolean, reason?: InputRejectionReason): void;
}

export class CallerPermissions {
  private readonly pending = new Map<string, { resolve: (choice: PermissionChoice) => void; timer: ReturnType<typeof setTimeout> }>();
  private counter = 0;

  constructor(
    private readonly host: CallerPermissionHost,
    /** `denialText`: the text a denial carries to the harness, where its wire takes one; the events record it. */
    private readonly options: { autonomy: AutonomyLevel; policy: "default" | "deny"; timeoutMs: number; denialText?: string },
  ) {}

  /** The ids a `permission_decision` may name now. */
  ids(): Set<string> { return new Set(this.pending.keys()); }

  /** Asks the caller about one native request. `raw` is the harness's line. */
  ask(tool: string, input: Record<string, unknown>, raw: string | null): Promise<PermissionChoice> {
    if (this.pending.size >= MAX_PENDING_CALLER_PERMISSIONS) return Promise.resolve("deny");
    const requestId = `permission-${++this.counter}`;
    this.host.emit((seq, id) => buildEvent(seq, id, "permission_request", raw, { request_id: requestId, tool, input, options: ["allow", "deny"] }));
    if (this.options.policy === "deny") {
      const text = this.options.denialText;
      this.host.emit((seq, id) => text === undefined ? buildEvent(seq, id, "permission_denied", null, { request_id: requestId, tool })
        : buildPermissionDenied(seq, id, requestId, tool, text));
      return Promise.resolve("deny");
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(requestId, "deny", "timeout"), this.options.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, timer });
    });
  }

  /** One `permission_decision` line that passed the input grammar. */
  decide(inputSeq: number, message: Extract<InputMessage, { type: "permission_decision" }>): void {
    if (!this.pending.has(message.request_id)) { this.host.ack(inputSeq, false, "unknown_request"); return; }
    if (message.updated_input !== undefined || message.message !== undefined) { this.host.ack(inputSeq, false, "unsupported"); return; }
    if (message.decision === "allow" && this.options.autonomy === "read-only") {
      this.settle(message.request_id, "deny", "deny");
      this.host.ack(inputSeq, false, "autonomy_escalation");
      return;
    }
    this.settle(message.request_id, message.decision, message.decision);
    this.host.ack(inputSeq, true);
  }

  /** Denies everything pending: the turn or the session is ending. */
  supersede(): void {
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, "deny", "superseded");
  }

  private settle(requestId: string, choice: PermissionChoice, resolution: "allow" | "deny" | "timeout" | "superseded"): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    this.host.emit((seq, id) => buildPermissionResolved(seq, id, requestId, resolution, resolution === "allow" ? undefined : this.options.denialText));
    entry.resolve(choice);
  }
}

/** The `tool` and `input` of a `permission_request` for one ACP tool call:
 * the call's kind, and the call object as the harness sent it. */
export function acpPermissionSubject(toolCall: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
  const named = [toolCall["kind"], toolCall["title"]].find((value) => typeof value === "string" && value !== "") as string | undefined;
  return { tool: named ?? "other", input: toolCall };
}
