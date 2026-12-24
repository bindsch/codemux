/**
 * The Playwright MCP carrier for aider.
 *
 * Aider 0.86.2 has no MCP client, so no flag or file can attach the
 * server to it. Codemux attaches the server to its own tool loop instead
 * (tool-loop/chat-loop.ts), which stands in for the provider endpoint of
 * the run: the model is told about the browser tools, and codemux runs
 * the calls. This needs a provider override, because the loop stands in
 * for an OpenAI-compatible endpoint.
 *
 * The server is the trust-checked `playwright-mcp` binary every other
 * carrier uses (mcp.ts). Other harnesses start it as their own child,
 * inside the sandbox. Here codemux starts it, so it wraps the server in
 * scode itself, with the options of the launch: the browser runs under
 * the same file and network policy as aider does. The server's
 * environment holds no provider key, of the override or of the operator,
 * and no `--pass-env` name (toolServerEnv).
 *
 * The server's tools that run caller-supplied code in the server's own
 * process (`browser_run_code*`) are a shell by another name. They are
 * offered only at medium and high autonomy, where aider itself runs
 * shell commands without asking.
 *
 * The server starts with the first model request and stops with the run
 * or session.
 */
import { ALLOWED_CREDENTIAL_ENV } from "./environment.js";
import { assertExecutablesUnchanged, executableCheck, resolveTrustedCommand, trustCheckedCommandChecks, trustCheckedCommandPaths, type ExecutableCheck } from "./executable-security.js";
import { assertCompatibleScode, assertNoProjectScodePolicy, resolveScodeExecutableForEnv,
  scodeSupportsAllowRo, scodeSupportsAllowStaged, scodeSupportsNoCredentialSync, scodeSupportsNoLoginStore } from "./cli-runtime/scode.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_SERVER, playwrightServerArgs } from "./mcp.js";
import { deniesPlaywrightCodeTools, isPlaywrightCodeTool } from "./playwright-code-tools.js";
import { playwrightRegistryDir, type PlaywrightSocketDir } from "./playwright-sandbox.js";
import { buildSandboxEnv, buildScodeCommand, type SandboxOptions } from "./sandbox.js";
import { withOperatorReadOnlyGrants } from "./sandbox-operator-grants.js";
import { malformedToolResult, McpStdioClient } from "./tool-loop/mcp-stdio.js";
import type { LoopTool, LoopToolSource } from "./tool-loop/chat-loop.js";
import type { AutonomyLevel } from "./types.js";

type Json = Record<string, any>;

export interface AiderPlaywrightOptions {
  cwd: string;
  autonomy: AutonomyLevel | undefined;
  /** The launch's sandbox options; the socket directory is already recorded on them. */
  sandbox: SandboxOptions;
  /** The child environment codemux builds for the harness. The server gets toolServerEnv of it. */
  env: Record<string, string>;
  socketDir: PlaywrightSocketDir;
  headless: boolean;
  /** The tools the server's inventory must hold, by name; the default is
   * REQUIRED_PLAYWRIGHT_TOOLS. An inventory without one fails the first
   * model request, and with it the run, instead of a run that goes on
   * without a browser. */
  requiredTools?: readonly string[];
  /** Test seam: the client in place of a spawned server. */
  client?: Pick<McpStdioClient, "start" | "listTools" | "callTool" | "close" | "closeSync">;
}

/** The environment of a tool server codemux starts itself: the harness
 * environment without any harness's credential names. The server runs
 * model-written code (`browser_run_code*`) and tool results go back to
 * the model, so a key in it is a key the model can read. The caller
 * builds `env` without the `--pass-env` names. */
export function toolServerEnv(env: Record<string, string>): Record<string, string> {
  const credentials = new Set(Object.values(ALLOWED_CREDENTIAL_ENV).flat());
  return Object.fromEntries(Object.entries(env).filter(([name]) => !credentials.has(name.toUpperCase())));
}

export { isPlaywrightCodeTool };

/** What every launch needs from the server: without navigation there is no browser to use. */
export const REQUIRED_PLAYWRIGHT_TOOLS: readonly string[] = ["browser_navigate"];

/** The text a tool message carries for one MCP result: its text blocks,
 * with a note for each block that is not text. Throws for a result
 * without a `content` list: the caller reports it to the model as an
 * error, never as an empty success. */
export function toolResultText(result: Json): string {
  // Any client's result, the injected ones of tests included.
  const malformed = malformedToolResult(result);
  if (malformed !== null) throw new Error(`the tool server sent a malformed tools/call result: ${malformed}`);
  const blocks = result.content as Json[];
  const text = blocks.map((block) => block?.type === "text" && typeof block.text === "string" ? block.text
    : `[${typeof block?.type === "string" ? block.type : "unknown"} content omitted]`).join("\n");
  return result.isError === true ? `Error: ${text}` : text;
}

export class AiderPlaywrightTools implements LoopToolSource {
  private client: AiderPlaywrightOptions["client"];
  private starting?: Promise<LoopTool[]>;
  private names = new Set<string>();
  /** Set by close(): a start still in progress then stops and starts nothing. */
  private closed = false;
  /** What the server process is given, before the socket and sandbox names are added. */
  readonly serverEnvironment: Record<string, string>;

  constructor(private readonly options: AiderPlaywrightOptions) {
    this.client = options.client;
    this.serverEnvironment = toolServerEnv(options.env);
  }

  /** The server's own command, before scode wraps it, and the binary's trust check.
   * Below medium the command is codemux's tool filter with the server
   * as its last word (playwright-code-filter.ts); the loop's own rule
   * (isPlaywrightCodeTool below) stays as a second layer. */
  serverWords(): { words: string[]; check: ExecutableCheck | null } {
    const built = buildPlaywrightSandboxMcp(true, { enabled: true, pathEnv: this.serverEnvironment.PATH ?? "", forbiddenRoot: this.options.cwd, autonomy: this.options.autonomy });
    const config = JSON.parse(built.args[1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
    const entry = config.mcpServers[PLAYWRIGHT_MCP_SERVER]!;
    return { words: [entry.command, ...entry.args, ...playwrightServerArgs({ headless: this.options.headless })], check: built.check };
  }

  /** The scode command and environment of the server. */
  private async serverCommand(): Promise<{ argv: string[]; env: Record<string, string | undefined>; recheck: () => void }> {
    const { cwd, sandbox, socketDir } = this.options;
    const env = this.serverEnvironment;
    const { words: server, check } = this.serverWords();
    assertNoProjectScodePolicy(cwd);
    const scode = resolveScodeExecutableForEnv(env, cwd);
    if (!scode) throw new Error("scode is not installed");
    const scodeCheck = executableCheck(scode);
    const version = await assertCompatibleScode(scode, cwd, env);
    const resolved = resolveTrustedCommand(server, "Playwright MCP server", cwd, env.PATH ?? "");
    const serverEnv = { ...env, PWTEST_SOCKETS_DIR: socketDir.path, PWTEST_SERVER_REGISTRY: playwrightRegistryDir(socketDir.path) };
    const argv = buildScodeCommand(resolved, cwd, this.options.autonomy, withOperatorReadOnlyGrants({ ...sandbox }), scode, serverEnv,
      scodeSupportsAllowRo(version), scodeSupportsAllowStaged(version), scodeSupportsNoLoginStore(version), undefined, scodeSupportsNoCredentialSync(version));
    return { argv, env: buildSandboxEnv(serverEnv, sandbox), recheck: () => assertExecutablesUnchanged(argv, "Playwright MCP server",
      [...trustCheckedCommandPaths(resolved), scode],
      [...trustCheckedCommandChecks(resolved), ...(scodeCheck === null ? [] : [scodeCheck]), ...(check === null ? [] : [check])]) };
  }

  tools(): Promise<readonly LoopTool[]> {
    return this.starting ??= this.startServer().catch((error: unknown) => {
      // A failed start is not kept: the server is stopped, and the next
      // model request starts a new one.
      try { this.client?.closeSync(); } catch { /* the start error is the one reported */ }
      this.client = this.options.client;
      this.starting = undefined;
      throw error;
    });
  }

  /** Refuses to go on after close(). Called after every await of the
   * start: a server spawned after the socket directory was finalized would
   * outlive the run. The throw reaches tools(), which stops a client that
   * was already started. */
  private assertOpen(): void {
    if (this.closed) throw new Error("the Playwright tool server was closed while it started");
  }

  private async startServer(): Promise<LoopTool[]> {
    this.assertOpen();
    if (this.client === undefined) {
      const command = await this.serverCommand();
      this.assertOpen();
      command.recheck();
      this.client = new McpStdioClient(command.argv, command.env, this.options.cwd);
    }
    await this.client.start();
    this.assertOpen();
    const allowCode = !deniesPlaywrightCodeTools(this.options.autonomy);
    const listed = await this.client.listTools();
    const missing = (this.options.requiredTools ?? REQUIRED_PLAYWRIGHT_TOOLS).filter((name) => !listed.some((tool) => tool.name === name));
    if (missing.length > 0) {
      throw new Error(`the Playwright tool server's inventory lacks ${missing.map((name) => JSON.stringify(name)).join(", ")}: it lists ${listed.length} tool${listed.length === 1 ? "" : "s"}`);
    }
    this.assertOpen();
    const tools = listed.filter((tool) => allowCode || !isPlaywrightCodeTool(tool.name));
    this.names = new Set(tools.map((tool) => tool.name));
    return tools.map((tool) => ({ name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        parameters: tool.inputSchema ?? { type: "object", properties: {} } }));
  }

  async call(name: string, rawArguments: string, _callId?: string, signal?: AbortSignal): Promise<string> {
    if (!this.names.has(name)) return `Error: no tool named ${JSON.stringify(name)} exists`;
    let input: unknown;
    try { input = JSON.parse(rawArguments === "" ? "{}" : rawArguments); } catch { input = null; }
    if (typeof input !== "object" || input === null || Array.isArray(input)) return "Error: the tool call arguments are not a JSON object";
    try { return toolResultText(await this.client!.callTool(name, input as Json, signal)); }
    catch (error) { return `Error: ${error instanceof Error ? error.message : String(error)}`; }
  }

  async close(): Promise<void> {
    this.closed = true;
    try { await this.client?.close(); } finally { this.options.socketDir.finalize(); }
  }

  closeSync(): void {
    this.closed = true;
    try { this.client?.closeSync(); } finally { this.options.socketDir.finalize(); }
  }
}
