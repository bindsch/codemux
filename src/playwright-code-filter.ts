/**
 * The command codemux hands a harness for the Playwright MCP server.
 *
 * At `medium` and `high` it is the server itself. Below `medium`, and
 * when the level is not stated, it is codemux's MCP tool filter
 * (mcp-tool-filter-main.ts) with the server as its child: the filter
 * removes the code-execution tools from every tools/list page and
 * refuses a call of one (the rule: playwright-code-tools.ts).
 *
 * The filter runs under the runtime codemux itself runs under, by
 * absolute path, with the launcher's flags: no `.env` file, no install,
 * and the package's own empty bunfig, so the working directory the
 * harness starts it in cannot add a preload (bin/codemux). The harness
 * starts it inside its sandbox, where it starts the server: the server
 * keeps the sandbox, environment and working directory it had. The
 * filter reads four files of the codemux package and the runtime's
 * executable (toolFilterFiles). Where the sandbox does not show them (a
 * strict sandbox, or on Linux an install outside HOME, the project and
 * the system roots), the scode command grants exactly these files
 * read-only (src/sandbox.ts, the `playwrightMcp` option).
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES, PLAYWRIGHT_CODE_TOOL_PREFIX } from "./playwright-code-tools.js";
import type { AutonomyLevel } from "./types.js";

const ROOT = join(import.meta.dir, "..");

/** The filter's entry point in this codemux package. */
export const MCP_TOOL_FILTER_SCRIPT = join(ROOT, "src", "mcp-tool-filter-main.ts");

/** Every file the filter process reads, by canonical path: the runtime's
 * executable, the package's empty bunfig, the entry point and the two
 * modules it imports. A file that does not exist is left out; the filter
 * then fails to start, and the harness has no Playwright server. */
export function toolFilterFiles(): string[] {
  const [runtime, ...rest] = toolFilterRuntime.command();
  const config = rest.find((word) => word.startsWith("--config="))?.slice("--config=".length);
  const files = [runtime!, ...(config === undefined ? [] : [config]), MCP_TOOL_FILTER_SCRIPT, join(ROOT, "src", "mcp-tool-filter.ts"), join(ROOT, "src", "mcp-line-frames.ts")];
  return files.flatMap((file) => { try { return [realpathSync(file)]; } catch { return []; } });
}

/** The runtime invocation of the filter, as the launcher invokes codemux.
 * The object is the seam a test points elsewhere. */
export const toolFilterRuntime = {
  command: (): string[] => [process.execPath, "--no-env-file", "--no-install", `--config=${join(ROOT, "bunfig.runtime.toml")}`, MCP_TOOL_FILTER_SCRIPT],
};

/** The filter's own arguments: the prefix, then the exact names. */
export const PLAYWRIGHT_FILTER_RULE: readonly string[] = [
  "--deny-prefix", PLAYWRIGHT_CODE_TOOL_PREFIX,
  ...PLAYWRIGHT_CODE_TOOL_NAMES.flatMap((name) => ["--deny-name", name]),
];

export interface ServerCommand { command: string; args: string[] }

/** The server command for a launch at this level. The server's own
 * arguments come last in both forms, so a caller may append more. */
export function playwrightServerCommand(binary: string, serverArgs: readonly string[], autonomy: AutonomyLevel | undefined): ServerCommand {
  if (!deniesPlaywrightCodeTools(autonomy)) return { command: binary, args: [...serverArgs] };
  const [command, ...runtime] = toolFilterRuntime.command();
  return { command: command!, args: [...runtime, ...PLAYWRIGHT_FILTER_RULE, "--", binary, ...serverArgs] };
}

/** Whether a server command (the command, then its arguments) is the
 * filter in front of a server, and that server's own command when it is. */
export function filteredServerCommand(argv: readonly string[]): string[] | null {
  const script = argv.indexOf(MCP_TOOL_FILTER_SCRIPT);
  const separator = argv.indexOf("--", script + 1);
  if (script < 1 || separator < 0) return null;
  const rule = argv.slice(script + 1, separator);
  if (rule.length !== PLAYWRIGHT_FILTER_RULE.length || rule.some((token, index) => token !== PLAYWRIGHT_FILTER_RULE[index])) return null;
  return argv.slice(separator + 1);
}
