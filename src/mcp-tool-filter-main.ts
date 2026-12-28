/**
 * codemux's MCP tool filter: a stdio MCP server that starts another one
 * and removes some of its tools.
 *
 *   bun mcp-tool-filter-main.ts [--deny-prefix P]... [--deny-name N]... -- <server> [args...]
 *
 * It forwards every message both ways, with two exceptions
 * (mcp-tool-filter.ts): a denied tool is removed from every tools/list
 * page, and a tools/call of a denied tool is answered with a JSON-RPC
 * error and never reaches the server.
 *
 * codemux puts this in front of the Playwright MCP server below
 * `--auto medium` (playwright-code-filter.ts). The harness starts it
 * inside its sandbox, so the server gets the environment, the working
 * directory and the sandbox it had without the filter.
 *
 * Anything the filter cannot judge ends it: a server line that is not
 * JSON, or a message above the size limit. The server is stopped and the
 * filter exits with 1, so the harness sees a failed server, never an
 * unfiltered one.
 */
import { spawn } from "node:child_process";
import { McpLineFrames } from "./mcp-line-frames.js";
import { McpToolFilter } from "./mcp-tool-filter.js";

/** How long the server gets to exit after its input closed or it was signaled. */
const SERVER_EXIT_WAIT_MS = 3000;
const USAGE_EXIT = 64;

interface FilterArguments { names: string[]; prefixes: string[]; server: string[] }

export function parseFilterArguments(argv: readonly string[]): FilterArguments {
  const names: string[] = [], prefixes: string[] = [];
  let index = 0;
  for (; index < argv.length && argv[index] !== "--"; index += 2) {
    const option = argv[index], value = argv[index + 1];
    if ((option !== "--deny-prefix" && option !== "--deny-name") || value === undefined || value === "" || value === "--") {
      throw new Error(`unexpected argument ${JSON.stringify(option)}`);
    }
    (option === "--deny-prefix" ? prefixes : names).push(value);
  }
  const server = argv.slice(index + 1);
  if (argv[index] !== "--" || server.length === 0) throw new Error("no server command after --");
  if (names.length === 0 && prefixes.length === 0) throw new Error("no tool is denied");
  return { names, prefixes, server };
}

/** What the filter reads, writes and ends: the process's own streams and
 * exit when it runs as a program (processHost), stand-ins in a test. */
export interface FilterHost {
  /** The arguments after the script's name. */
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: { write(text: string): unknown };
  /** Ends the filter with a status. The process's own never returns. */
  exit(code: number): void;
  onSignal(signal: NodeJS.Signals, handler: () => void): void;
  /** SERVER_EXIT_WAIT_MS unless a test shortens it. */
  serverExitWaitMs?: number;
}

function processHost(): FilterHost {
  return { argv: process.argv.slice(2), stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
    exit: process.exit.bind(process), onSignal: process.on.bind(process) };
}

export function runToolFilter(host: FilterHost): void {
  const { stdin, stdout, stderr } = host;
  const serverExitWaitMs = host.serverExitWaitMs ?? SERVER_EXIT_WAIT_MS;
  let parsed: FilterArguments;
  try { parsed = parseFilterArguments(host.argv); }
  catch (error) {
    stderr.write(`codemux mcp-tool-filter: ${(error as Error).message}\n`);
    host.exit(USAGE_EXIT);
    return;
  }
  const filter = new McpToolFilter(parsed);
  const child = spawn(parsed.server[0]!, parsed.server.slice(1), { stdio: ["pipe", "pipe", "inherit"], shell: false });
  const serverIn = child.stdin!, serverOut = child.stdout!;
  let ending = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  /** The writes to the client that have not left the process yet. */
  let unwritten = 0;
  let exitCode: number | null = null;
  /** Exits once everything written to the client has left the process. */
  const exit = (code: number): void => {
    exitCode ??= code;
    if (unwritten === 0) host.exit(exitCode);
  };
  const toClient = (text: string, source: NodeJS.ReadableStream): void => {
    unwritten++;
    const flushed = stdout.write(text, () => { unwritten--; if (exitCode !== null && unwritten === 0) host.exit(exitCode); });
    if (!flushed) { source.pause(); stdout.once("drain", () => source.resume()); }
  };

  /** Stops the server and exits when it is gone, or after the wait. */
  const end = (code: number, why?: string, signal: NodeJS.Signals = "SIGTERM"): void => {
    if (ending) return;
    ending = true;
    if (why !== undefined) stderr.write(`codemux mcp-tool-filter: ${why}\n`);
    stdin.pause();
    if (child.exitCode !== null || child.signalCode !== null) { exit(code); return; }
    child.once("close", () => exit(code));
    try { child.kill(signal); } catch { /* gone already */ }
    killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone already */ } host.exit(code); }, serverExitWaitMs);
  };

  child.on("error", (error) => { stderr.write(`codemux mcp-tool-filter: the server did not start: ${error.message}\n`); host.exit(127); });
  // "close" comes after the server's output was read to its end.
  child.on("close", (code) => { clearTimeout(killTimer); if (!ending) exit(code ?? 1); });
  serverIn.on("error", () => end(1, "the server's input failed"));
  // The client is gone: nothing more can be delivered.
  stdout.on("error", () => { unwritten = 0; end(1); });

  /** Writes to the server with backpressure: the client's input is paused while the server's is full. */
  const toServer = (text: string): void => {
    if (!serverIn.write(text)) { stdin.pause(); serverIn.once("drain", () => stdin.resume()); }
  };

  const fromClient = new McpLineFrames(), fromServer = new McpLineFrames();
  const fromClientLine = (line: string): void => {
    const { forward, reply } = filter.fromClient(line);
    if (forward !== null) toServer(`${forward}\n`);
    if (reply !== null) toClient(`${reply}\n`, stdin);
  };
  const serverFailure = (error: unknown): string =>
    error instanceof Error && error.message.startsWith("a message") ? `the server sent ${error.message}` : (error as Error).message;
  stdin.on("data", (chunk: Buffer) => {
    if (ending) return;
    let lines: string[];
    try { lines = fromClient.push(chunk); } catch (error) { end(1, `the client sent ${(error as Error).message}`); return; }
    for (const line of lines) fromClientLine(line);
  });
  // The client closed its side: the server reads the end of its input and
  // exits; one that does not is stopped after the wait.
  stdin.on("end", () => {
    // A last message without a newline is judged like the others (review 29).
    if (!ending) {
      try { const last = fromClient.end(); if (last !== null) fromClientLine(last); }
      catch (error) { end(1, `the client sent ${(error as Error).message}`); return; }
    }
    serverIn.end();
    killTimer = setTimeout(() => end(0, undefined, "SIGTERM"), serverExitWaitMs);
  });
  serverOut.on("data", (chunk: Buffer) => {
    if (ending) return;
    try { for (const line of fromServer.push(chunk)) toClient(`${filter.fromServer(line)}\n`, serverOut); }
    catch (error) { end(1, serverFailure(error)); }
  });
  // The server's output ended: a last message without a newline is judged
  // like the others, so one the filter cannot judge exits 1 (review 29).
  serverOut.on("end", () => {
    if (ending) return;
    try { const last = fromServer.end(); if (last !== null) toClient(`${filter.fromServer(last)}\n`, serverOut); }
    catch (error) { end(1, serverFailure(error)); }
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) host.onSignal(signal, () => end(1, undefined, signal));
}

if (import.meta.main) runToolFilter(processHost());
