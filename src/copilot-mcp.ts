import { buildPlaywrightSandboxMcp, type PlaywrightMcpOptions, type PlaywrightSandboxMcp } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES } from "./playwright-code-tools.js";

/** Installed 1.0.103 cli-main.js n1t consumes additionalMcpConfig as
 * inline JSON or @file. Its stdio registry adapter emits
 * {type:"stdio",command,args,tools:["*"]} (read 2026-11-09). */
export function buildCopilotPlaywrightMcp(
  sandboxed: boolean | undefined,
  options: PlaywrightMcpOptions
): PlaywrightSandboxMcp {
  const { autonomy } = options;
  // Below medium the entry's command is codemux's tool filter (playwright-code-filter.ts).
  const built = buildPlaywrightSandboxMcp(sandboxed, options);
  if (built.args.length === 0) return built;
  const config = JSON.parse(built.args[1]!) as {
    mcpServers: { playwright: { command: string; args: string[] } };
  };
  return {
    check: built.check,
    args: ["--additional-mcp-config", JSON.stringify({
      mcpServers: { playwright: { ...config.mcpServers.playwright, type: "stdio", tools: ["*"] } },
    }),
    // Below medium the code-execution tools are also denied by name
    // (`--deny-tool='MyMCP(denied_tool)'`, 1.0.85 help, read 2026-12-12;
    // playwright-code-tools.ts). A deny outranks `--allow-all-tools`.
    ...(deniesPlaywrightCodeTools(autonomy) ? PLAYWRIGHT_CODE_TOOL_NAMES.flatMap((tool) => ["--deny-tool", `playwright(${tool})`]) : [])],
  };
}
