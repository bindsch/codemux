/**
 * The experiment carrier for agy: a Streamable HTTP entry planted in the
 * private home's global MCP configuration, and agy's own conversation
 * database as the evidence (src/agy-experiment-evidence.ts).
 *
 * agy 1.5.25, read 2026-12-07 and run live on Linux the same day:
 *
 * - `~/.gemini/config/mcp_config.json` takes `mcpServers.<name>` with
 *   `url`, `headers`, `timeoutSeconds` and `tools.<tool>.eager`. A tool
 *   that is not eager is "lazy": the model gets only its name in the
 *   system prompt and calls the built-in `call_mcp_tool`, so no
 *   definition rides in the request. Every experiment tool is marked
 *   eager; the relay lists the server's tools before launch for that.
 * - agy has no flag that removes its built-in tools, and no permission
 *   rule covers web search. A custom main agent with `tools: []`
 *   (`~/.gemini/config/agents/<name>/agent.md`, started with `--agent`)
 *   does: the model request then declares the experiment tools plus
 *   `list_resources`, `read_resource` and `manage_task`, and nothing else
 *   (live, 2026-12-07). A resource read of the experiment server is
 *   recorded as `harness_builtin_call` and allowed; models do call it. The private settings still deny the built-in
 *   actions and allow only `mcp(<server>/*)`. A denied attempt is the
 *   harness's own error to the model (`model_tool_error`); any other
 *   tool step outside the experiment fails the run.
 * - A result marked isError reaches the model after the header
 *   "Encountered error in tool execution: " (opt-in agy-error-header).
 * - The stream announces each tool step (`state: "ACTIVE"`, step index,
 *   `tool_name`, display parameters) before agy calls the server, and the
 *   MCP request's `_meta.progressToken` ends in that step index. That
 *   pair is the call's native identity before dispatch.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ExperimentHttpRelay, type ExperimentRelayCall } from "./experiment-relay.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import { experimentToolTimeoutSeconds, type ExperimentSpec } from "./experiment-mcp.js";
import { MAX_CAPTURE_BYTES, type StdoutSink } from "./process-runner.js";
import { capturePrefix } from "./experiment-capture.js";
import { agyMcpConfigPath } from "./agy-playwright-mcp.js";
import { summarizeAgyStream } from "./agy-stream.js";
import { AGY_DENIED_ACTIONS, MAX_AGY_SETTINGS_BYTES } from "./adapters/agy-settings.js";
import { readFileBytesBounded, readUtf8FileBounded } from "./file-io.js";
import type { JsonObject } from "./experiment-server.js";
import { AGY_ERROR_HEADER, AGY_EVIDENCE_BOUNDARY, AGY_INVALID_ARGUMENTS, AGY_VALIDATION_HEADER, AGY_EXPERIMENT_PREFIX, AGY_EXPERIMENT_SCHEMA, AGY_RESOURCE_TOOLS, agyExperimentToolName,
  type AgyRefusedStep, type AgyResourceRead, assertAgyExperimentResult,
  readAgyModelRequests, verifyAgyExperimentEvidence } from "./agy-experiment-evidence.js";

export type AgyExperimentRelay = Pick<ExperimentHttpRelay, "token" | "url" | "spec" | "recordingPath" | "calls" | "toolDefinitions" |
  "record" | "preloadInventory" | "failureError" | "resolveCallId" | "validateResult" | "onFailure" | "start" | "finish" | "fail" |
  "terminateProtocol" | "close" | "closeSync">;

/** The MCP protocol revision agy 1.5.25 asks for in `initialize`. */
const AGY_MCP_PROTOCOL = "2025-11-25";
const MAX_EVIDENCE_BYTES = 256 * 1024 * 1024;
const MAX_NATIVE_STEPS = 10_000;
/** A request whose native step never appears fails after this window. */
const STEP_RESOLVE_WINDOW_MS = 10_000;
/** Step types that carry conversation text, not a tool attempt. */
const TEXT_STEPS = new Set<unknown>(["user_input", "agent_response"]);

/** Whether a step's error is agy's own refusal under one of the deny
 * rules this run planted: the action it names must be a denied one. */
export function agyDeniedByRule(message: string | undefined): boolean {
  // The whole message, as agy 1.5.25 writes it: `permission check failed
  // for <action> "<argument>": Permission denied for <action>(<argument>).
  // Matches user-configured deny rule.` The action is read from the fixed
  // prefix, never from a position the argument's text could shift.
  const action = message === undefined ? undefined
    : /^permission check failed for ([a-z_]+) [^]*: Permission denied for \1\([^]*\)\. Matches user-configured deny rule\.$/.exec(message)?.[1];
  return action !== undefined && action !== "mcp" && AGY_DENIED_ACTIONS.includes(action);
}
/** Keys agy's stream leaves out of a tool step's display parameters. */
const DISPLAY_DROPPED = new Set(["toolAction", "toolSummary", "Cwd", "RunPersistent", "RequestedTerminalID",
  "WaitMsBeforeAsync", "NotificationTimeoutSeconds"]);
const DISPLAY_RUNES = 512;

/** A value as agy's stream displays it: strings cut to 512 runes plus an
 * ellipsis, recursively. The display is only the pre-dispatch identity
 * check; the database comparison afterwards is exact. */
export function agyDisplayValue(value: unknown): unknown {
  if (typeof value === "string") {
    const runes = [...value];
    return runes.length > DISPLAY_RUNES ? `${runes.slice(0, DISPLAY_RUNES).join("")}…` : value;
  }
  if (Array.isArray(value)) return value.map(agyDisplayValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, agyDisplayValue(entry)]));
  }
  return value;
}

function agyDisplayParameters(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  return agyDisplayValue(Object.fromEntries(Object.entries(input).filter(([key]) => !DISPLAY_DROPPED.has(key))));
}

/** The private MCP configuration: one Streamable HTTP entry for the
 * relay, every experiment tool eager. */
export function agyExperimentMcpConfig(relay: Pick<AgyExperimentRelay, "url" | "token" | "spec" | "toolDefinitions">): Record<string, unknown> {
  // fromEntries defines own properties: assigning `__proto__` on a plain
  // object would set its prototype and drop that tool from the JSON.
  const tools = Object.fromEntries((relay.toolDefinitions ?? []).map((tool) => [String(tool.name), { eager: true }]));
  return { mcpServers: { [relay.spec.name]: {
    url: relay.url,
    headers: { Authorization: `Bearer ${relay.token}` },
    timeoutSeconds: experimentToolTimeoutSeconds(relay.spec),
    tools,
  } } };
}

/** The custom agent every experiment run starts (`--agent`). Its empty
 * `tools` list removes agy's built-in tools from the model request, web
 * search included, which no permission rule can deny; it has no body, so
 * agy's own prompt sections stay. agy still declares `list_resources`,
 * `read_resource` and `manage_task` (AGY_RESIDUAL_TOOLS). */
export const AGY_EXPERIMENT_AGENT = "codemux-experiment";
export function agyExperimentAgentFile(): string {
  return ["---", `name: ${AGY_EXPERIMENT_AGENT}`, "description: Runs with the experiment server's tools only.",
    "mainAgent: true", "subagent: false", "inheritMcp: true", "tools: []", "---", ""].join("\n");
}

/** Built-in actions stay denied; only this run's server is allowed. */
export function agyExperimentSettings(server: string): Record<string, unknown> {
  return { permissions: {
    allow: [`mcp(${server}/*)`],
    deny: AGY_DENIED_ACTIONS.filter((action) => action !== "mcp").map((action) => `${action}(*)`),
  } };
}

/** `ran` stays true once any frame of the step finished or carried output. */
interface NativeStep { conversation: string; index: number; name: string; parameters: unknown; state: string; error?: string; ran: boolean;
  /** Whether any frame stated the parameters (an empty call states none). */
  stated: boolean }

export class AgyExperimentRun implements StdoutSink {
  readonly relay: AgyExperimentRelay;
  private capture = "";
  private pendingLine = "";
  private bytes = 0;
  private conversation?: string;
  /** The status of each terminal result event the stream carried. */
  private readonly results: string[] = [];
  private readonly steps = new Map<number, NativeStep>();
  private readonly stepOfCall = new Map<ExperimentRelayCall, number>();
  private readonly waiters = new Set<() => void>();
  private preparing?: Promise<void>;
  private completing?: Promise<void>;
  private closing?: Promise<void>;
  private finished = false;
  private interrupted = false;
  private copied = false;
  private evidencePath?: string;
  private removeFailureListener?: () => void;

  constructor(spec: ExperimentSpec, cwd: string, private readonly home: string, environment: NodeJS.ProcessEnv,
    private readonly prompt: string, relay?: AgyExperimentRelay) {
    if (!spec.accept_harness_schema?.includes(AGY_EXPERIMENT_SCHEMA)) {
      throw new ExperimentFailure(Code.InventoryMismatch, `agy requires explicit ${AGY_EXPERIMENT_SCHEMA} schema acceptance`);
    }
    if (!spec.accept_harness_prefix?.includes(AGY_EXPERIMENT_PREFIX)) {
      throw new ExperimentFailure(Code.UnsupportedResult, `agy requires explicit ${AGY_EXPERIMENT_PREFIX} acceptance`);
    }
    this.relay = relay ?? new ExperimentHttpRelay(spec, cwd, environment);
    this.relay.validateResult = assertAgyExperimentResult;
    this.relay.resolveCallId = (call, request) => this.resolveNativeCall(call, request);
  }

  get recordingPath(): string { return this.relay.recordingPath; }
  get capturedOutput(): string { return this.capture; }
  get hasOutput(): boolean { return this.bytes > 0; }

  prepare(): Promise<void> {
    return this.preparing ??= (async () => {
      try {
        await this.relay.start();
        await this.relay.preloadInventory(AGY_MCP_PROTOCOL);
        const config = agyMcpConfigPath(this.home);
        mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
        // wx: the private home is freshly minted, so an existing file is
        // not this run's state.
        writeFileSync(config, `${JSON.stringify(agyExperimentMcpConfig(this.relay))}\n`, { mode: 0o600, flag: "wx" });
        const agent = join(dirname(config), "agents", AGY_EXPERIMENT_AGENT);
        mkdirSync(agent, { recursive: true, mode: 0o700 });
        writeFileSync(join(agent, "agent.md"), agyExperimentAgentFile(), { mode: 0o600, flag: "wx" });
        const state = join(this.home, ".gemini", "antigravity-cli");
        mkdirSync(state, { recursive: true, mode: 0o700 });
        // A hermetic home holds no settings. The check's control home holds
        // the planted operator settings, which keep everything but their
        // permissions.
        const settings = join(state, "settings.json");
        const planted = existsSync(settings) ? JSON.parse(readUtf8FileBounded(settings, { maxBytes: MAX_AGY_SETTINGS_BYTES, label: "agy private settings", noFollow: true })) : {};
        if (!planted || typeof planted !== "object" || Array.isArray(planted)) throw new Error("agy private settings are not an object");
        writeFileSync(settings, JSON.stringify({ ...planted, ...agyExperimentSettings(this.relay.spec.name) }), { mode: 0o600 });
      } catch (error) { this.relay.fail(error); throw error; }
    })();
  }

  start(write: (text: string) => void, end: () => void, abort: () => void): void {
    this.removeFailureListener = this.relay.onFailure(() => { this.wake(); abort(); });
    if (this.relay.failureError) { abort(); return; }
    write(`${JSON.stringify({ event: "user", message: { content: this.prompt } })}\n`);
    end();
  }

  push(chunk: string): void {
    if (this.finished) return;
    this.capture += capturePrefix(chunk, Math.max(0, MAX_CAPTURE_BYTES - this.bytes));
    this.bytes += Buffer.byteLength(chunk);
    try {
      if (this.bytes > MAX_CAPTURE_BYTES) throw new ExperimentFailure(Code.HarnessLogMissing, "agy stdout exceeds the capture bound");
      this.pendingLine += chunk;
      let newline: number;
      while ((newline = this.pendingLine.indexOf("\n")) >= 0) {
        const line = this.pendingLine.slice(0, newline);
        this.pendingLine = this.pendingLine.slice(newline + 1);
        if (line.trim()) this.frame(line);
      }
      this.wake();
    } catch (error) { this.relay.fail(error); this.wake(); }
  }

  private frame(line: string): void {
    let frame: JsonObject;
    try { frame = JSON.parse(line) as JsonObject; }
    catch { throw new ExperimentFailure(Code.Protocol, "agy stream holds a line that is not JSON"); }
    if (frame?.event === "init") {
      if (this.conversation !== undefined || typeof frame.conversation_id !== "string" || !frame.conversation_id) {
        throw new ExperimentFailure(Code.Protocol, "agy stream holds a second init frame, or one without a conversation");
      }
      this.conversation = frame.conversation_id;
    }
    if (frame?.event === "result") {
      // The verified database is this conversation's: a result of another
      // one is not this run's answer. Print mode lists there the tools it
      // auto-denied for want of a confirmation; the experiment's own tools
      // are allowed by rule, so any entry is a tool outside the experiment.
      const denied = Array.isArray(frame.result?.denied_actions) ? frame.result.denied_actions.length : frame.result?.denied_actions === undefined ? 0 : 1;
      this.results.push(frame.result?.conversation_id !== this.conversation ? "another conversation"
        : denied > 0 ? "denied actions" : String(frame.result?.status ?? ""));
    }
    const step = frame?.event === "step_update" ? frame.step_update : undefined;
    // Every step that is not conversation text is a tool attempt: agy
    // reports some built-ins under their own step type (`run_command`,
    // `command`, `unsandboxed`), not as `tool`.
    if (!step || TEXT_STEPS.has(step.step_type)) return;
    if (!Number.isInteger(step.step_index) || typeof step.conversation_id !== "string" || typeof step.state !== "string") {
      throw new ExperimentFailure(Code.CallIdUnresolved, "agy tool step lacks its conversation, index or state");
    }
    // A second conversation is a subagent's: its step indexes would collide
    // with this run's, and nothing in the experiment starts one.
    if (step.conversation_id !== this.conversation) {
      throw new ExperimentFailure(Code.UnknownTool, `agy reports a tool step of another conversation (${step.conversation_id})`);
    }
    if (!this.steps.has(step.step_index) && this.steps.size >= MAX_NATIVE_STEPS) {
      throw new ExperimentFailure(Code.Protocol, "agy tool steps exceed their bound");
    }
    // agy 1.5.25 reports some tool steps without a name: the finishing
    // frame of `list_resources` has step_type "unknown" and no tool_name,
    // and sometimes that is the step's only frame. An unnamed frame keeps
    // the name an earlier frame gave; the database names the rest.
    // A built-in reported under its own step type (`run_command`,
    // `command`, `unsandboxed`) is named by that type.
    const named = typeof step.tool_name === "string" ? step.tool_name
      : typeof step.tool_info?.name === "string" ? step.tool_info.name
        : step.step_type === "tool" || step.step_type === "unknown" ? "" : String(step.step_type);
    // Later frames of a step update its state; they never rename it. A
    // second tool under a claimed index would hide behind the first.
    const known = this.steps.get(step.step_index);
    if (known && known.name && named && known.name !== named) {
      throw new ExperimentFailure(Code.Protocol, `agy step ${step.step_index} changed from ${known.name} to ${named}`);
    }
    const name = named || known?.name || "";
    // Frames of one step that state its parameters state the same ones.
    const stated = step.tool_info?.parameters;
    if (known?.stated && stated !== undefined && !isDeepStrictEqual(known.parameters, stated)) {
      throw new ExperimentFailure(Code.Protocol, `agy step ${step.step_index} changed its parameters`);
    }
    this.steps.set(step.step_index, { conversation: step.conversation_id, index: step.step_index, name,
      parameters: stated ?? known?.parameters ?? {}, stated: known?.stated === true || stated !== undefined, state: step.state,
      ran: known?.ran === true || step.state === "DONE" || step.tool_info?.output !== undefined,
      error: typeof step.tool_info?.error?.message === "string" ? step.tool_info.error.message : undefined });
  }

  /** The step agy announced for this MCP request: the index its progress
   * token names, with the same tool and the same displayed arguments. */
  private async resolveNativeCall(call: ExperimentRelayCall, request: JsonObject): Promise<string> {
    const token = request.params?._meta?.progressToken;
    const index = typeof token === "string" && /:\d{1,9}$/.test(token) ? Number(token.slice(token.lastIndexOf(":") + 1)) : undefined;
    if (index === undefined) throw new ExperimentFailure(Code.CallIdUnresolved, "agy MCP request carries no step index in its progress token");
    const deadline = Date.now() + STEP_RESOLVE_WINDOW_MS;
    for (;;) {
      if (this.relay.failureError) throw this.relay.failureError;
      const step = this.steps.get(index);
      if (step) {
        // ACTIVE is the announcement before dispatch; a finished step
        // cannot be the identity of a request that is only arriving now.
        if (step.state !== "ACTIVE" || step.name !== agyExperimentToolName(this.relay.spec.name, call.name) ||
            !isDeepStrictEqual(step.parameters, agyDisplayParameters(call.input))) {
          throw new ExperimentFailure(Code.CallIdUnresolved, `agy step ${index} (${step.name}) does not match the MCP request for ${call.name}`);
        }
        if ([...this.stepOfCall.values()].includes(index)) throw new ExperimentFailure(Code.CallIdUnresolved, `agy step ${index} was already claimed`);
        this.stepOfCall.set(call, index);
        return `${step.conversation}:${index}`;
      }
      if (this.finished || this.interrupted || Date.now() >= deadline) {
        throw new ExperimentFailure(Code.CallIdUnresolved, `agy MCP request names step ${index}, which its stream never announced`);
      }
      await new Promise<void>((resolve) => {
        const waiter = (): void => { clearTimeout(timer); this.waiters.delete(waiter); resolve(); };
        const timer = setTimeout(waiter, 250);
        this.waiters.add(waiter);
      });
    }
  }

  private wake(): void { for (const resolve of [...this.waiters]) resolve(); this.waiters.clear(); }

  finish(options?: { timedOut: boolean; aborted?: boolean }): string {
    this.interrupted ||= options?.timedOut === true || options?.aborted === true;
    // A last frame without its newline is still a frame: read or refused.
    const last = this.pendingLine;
    this.pendingLine = "";
    if (!this.finished && last.trim()) {
      try { this.frame(last); } catch (error) { this.relay.fail(error); }
    }
    this.finished = true; this.wake();
    return this.capture;
  }
  keptBytes(): number { return this.bytes; }
  closeProtocol(): void { this.removeFailureListener?.(); this.removeFailureListener = undefined; this.finished = true; this.wake(); }
  terminateProtocol(): void { this.interrupted = true; this.wake(); this.relay.terminateProtocol(); }

  complete(options?: { timedOut: boolean }): Promise<void> {
    this.interrupted ||= options?.timedOut === true;
    return this.completing ??= (async () => {
      try {
        this.preserve();
        if (this.interrupted || this.bytes > MAX_CAPTURE_BYTES) throw new ExperimentFailure(Code.HarnessLogMissing, "agy experiment capture was interrupted or oversized");
        this.relay.finish();
        this.verify();
      } catch (error) { this.relay.fail(error); }
      if (this.relay.failureError) throw this.relay.failureError;
    })();
  }

  private verify(): void {
    if (this.results.length !== 1 || this.results[0] !== "SUCCESS") {
      throw new ExperimentFailure(Code.HarnessLogMissing, `agy ended without one successful result event (${this.results.join(", ") || "none"})`);
    }
    // The same reading the command's own result uses: an unknown frame, a
    // malformed step, or anything after the result fails both, not one.
    if (summarizeAgyStream(this.capture).malformed) throw new ExperimentFailure(Code.Protocol, "agy native event stream is malformed");
    if (!this.evidencePath) throw new ExperimentFailure(Code.HarnessLogMissing, "agy wrote no conversation database for this run");
    const experimentSteps = new Set(this.stepOfCall.values());
    const experimentPrefix = agyExperimentToolName(this.relay.spec.name, "");
    // Steps agy refused itself: built-ins under the planted deny rule, and
    // experiment calls its schema check rejected (`header`, `parameters`).
    const deniedBuiltins = new Map<number, AgyRefusedStep>();
    // Steps the database must show to be a resource read of the experiment
    // server: the stream names them `list_resources`/`read_resource`, or
    // does not name them at all.
    const resourceSteps = new Map<number, { name: string; parameters: unknown }>();
    const resources: AgyResourceRead[] = [];
    for (const step of this.steps.values()) {
      if (experimentSteps.has(step.index)) continue;
      if (step.name === "" || AGY_RESOURCE_TOOLS.has(step.name)) { resourceSteps.set(step.index, { name: step.name, parameters: step.parameters }); continue; }
      if (step.name.startsWith(experimentPrefix) && step.state === "ERROR" && !step.ran && step.error?.startsWith(AGY_INVALID_ARGUMENTS)) {
        // agy's own schema check refused the model's arguments before any
        // request: the model got agy's validation error, as on Kimi. The
        // database must show exactly that (verifyAgyExperimentEvidence).
        this.relay.record("model_tool_error", { call_id: `${step.conversation}:${step.index}`, name: step.name,
          input: step.parameters, harness_output: step.error });
        deniedBuiltins.set(step.index, { name: step.name, error: step.error, header: AGY_VALIDATION_HEADER,
          ...(step.stated ? { parameters: step.parameters } : {}) });
        continue;
      }
      if (step.name.startsWith(experimentPrefix)) {
        // Any other experiment tool step with no relay request (a transport
        // failure, a step that claims it ran): the server was not asked.
        throw new ExperimentFailure(Code.Protocol, `agy reports experiment step ${step.index} (${step.name}, ${step.state}${step.error ? `: ${step.error}` : ""}), which never reached the relay`);
      }
      // A built-in: the planted deny rule's refusal is the model's error;
      // anything that ran, or failed otherwise, is outside the experiment.
      if (step.state === "ERROR" && !step.ran && agyDeniedByRule(step.error)) {
        this.relay.record("model_tool_error", { call_id: `${step.conversation}:${step.index}`, name: step.name,
          input: step.parameters, harness_output: step.error ?? "" });
        deniedBuiltins.set(step.index, { name: step.name, error: step.error ?? "" });
        continue;
      }
      throw new ExperimentFailure(Code.UnknownTool, `agy ran or left unfinished the tool ${step.name} (step ${step.index}), which is outside the experiment`);
    }
    const verified = verifyAgyExperimentEvidence(this.relay, readAgyModelRequests(this.evidencePath),
      (call) => this.stepOfCall.get(call) ?? -1, deniedBuiltins, { steps: resourceSteps, found: resources }, agyDisplayParameters);
    // agy's two MCP resource tools stay declared; a read of the experiment
    // server's (empty) resources is the harness's own tool, recorded and
    // kept out of the experiment-call counts, as Codex's resource trio is.
    for (const read of resources) {
      // Whatever parameters the stream stated for the step are the
      // recorded call's, in the stream's display form.
      const shown = this.steps.get(read.step)!;
      if (shown.stated && !isDeepStrictEqual(shown.parameters, agyDisplayParameters(read.input))) {
        throw new ExperimentFailure(Code.Protocol, `agy's stream and its record disagree about the parameters of step ${read.step}`);
      }
      this.relay.record("harness_builtin_call", { call_id: `${this.conversation}:${read.step}`, name: read.name,
        input: read.input, harness_output: read.output });
    }
    const t = Date.now() / 1000;
    for (const { call, nativeId, output } of verified) {
      const isError = call.result!.isError === true;
      this.relay.record("tool_call_identified", { call_id: call.call_id ?? null, native_tool_call_id: nativeId });
      this.relay.record("model_tool_result", { call_id: call.call_id ?? null, content: call.result!.content, output,
        is_error: isError, evidence_boundary: AGY_EVIDENCE_BOUNDARY, t });
      this.relay.record("result_comparison", { call_id: call.call_id ?? null, equal: true, harness: "agy",
        ...(isError ? { harness_prefix: AGY_EXPERIMENT_PREFIX, header: AGY_ERROR_HEADER } : {}), t });
    }
  }

  close(): Promise<void> { this.closeProtocol(); this.preserve(); return this.closing ??= this.relay.close(); }
  closeSync(): void { this.closeProtocol(); this.preserve(); this.relay.closeSync(); }

  /** Copies the stream and the conversation database out of the private
   * home before it is removed; verification reads the copy. */
  private preserve(): void {
    if (this.copied || !this.preparing) return;
    this.copied = true;
    try {
      this.relay.record("harness_stdout", { bytes_base64: Buffer.from(this.capture).toString("base64") });
    } catch (error) { this.relay.fail(error); }
    try {
      const conversations = join(this.home, ".gemini", "antigravity-cli", "conversations");
      if (!this.conversation || !/^[A-Za-z0-9-]{1,64}$/.test(this.conversation) || !existsSync(conversations)) return;
      // The sandboxed harness can write this tree. No directory on the way
      // may be a link: the copy must come from inside the private home.
      for (let directory = conversations; directory !== this.home; directory = dirname(directory)) {
        if (!lstatSync(directory).isDirectory()) throw new ExperimentFailure(Code.HarnessLogMissing, `agy conversation directory is not a plain directory: ${directory}`);
      }
      if (realpathSync(conversations) !== join(realpathSync(this.home), ".gemini", "antigravity-cli", "conversations")) {
        throw new ExperimentFailure(Code.HarnessLogMissing, "agy conversation directory resolves outside the private home");
      }
      const base = `${this.relay.recordingPath.replace(/\.jsonl$/, "")}.agy-conversation`;
      for (const name of readdirSync(conversations)) {
        const suffix = name.startsWith(`${this.conversation}.db`) ? name.slice(this.conversation.length) : null;
        if (suffix === null || !/^\.db(-wal|-shm)?$/.test(suffix)) continue;
        // The sandboxed harness can write this directory: a link or a FIFO
        // in place of the file is refused, never followed or waited on.
        const data = readFileBytesBounded(join(conversations, name), { maxBytes: MAX_EVIDENCE_BYTES, label: "agy conversation database", noFollow: true });
        writeFileSync(`${base}${suffix}`, data, { mode: 0o600, flag: "wx" });
        this.relay.record("agy_evidence_copy", { path: `${base}${suffix}`, bytes: data.length });
        if (suffix === ".db") this.evidencePath = `${base}.db`;
      }
    } catch (error) { this.relay.fail(error); }
  }
}
