/**
 * The Playwright MCP tools that run caller-supplied code in the server's
 * own Node process, and the one rule every launch applies to them.
 *
 * `browser_run_code_unsafe` (`browser_run_code` before @playwright/mcp
 * renamed it) takes JavaScript from the model and runs it in the server
 * process, not in the page. It is a shell by another name.
 *
 * The rule: at `read-only` and `low`, which grant no shell, the server is
 * attached without these tools; at `medium` and `high` it is attached
 * with them. It holds on run, check, session turns and the TUI, for every
 * harness that takes `--enable-playwright-mcp`.
 *
 * One mechanism carries it everywhere: below `medium` the server command
 * codemux hands the harness is codemux's MCP tool filter in front of the
 * server (playwright-code-filter.ts). The filter matches the prefix, so a
 * code-execution tool that a later Playwright release names differently
 * under the same prefix is covered, and no harness needs a per-tool
 * setting. The shared entry builder (mcp.ts, buildPlaywrightSandboxMcp)
 * and Goose's own (goose-playwright.ts) apply it; a caller that states no
 * level gets the filter.
 *
 * Some harnesses also carry a rule of their own, kept as a second layer:
 * - Claude, Z.AI: `--disallowedTools` or the settings deny (adapters/claude.ts);
 * - Aider: codemux's own tool loop does not offer the tools (aider-playwright.ts);
 * - Antigravity: `permissions.deny` rules beside the allow rule (agy-playwright-mcp.ts);
 * - Pi: the generated extension does not register them (pi-mcp-extension.ts);
 * - Codex: `mcp_servers.playwright.disabled_tools` (codex-playwright-mcp.ts);
 * - Gemini, Qwen: `excludeTools` on the server entry (gemini-mcp.ts, mcp.ts);
 * - Copilot: `--deny-tool playwright(<tool>)` (copilot-mcp.ts);
 * - Kimi: `disabledTools` on the server entry (kimi-run-policy.ts);
 * - OpenCode: a `permission` deny for `playwright_browser_run_code*` (opencode-launch-config.ts);
 * - OpenHands: a `tools` entry with `enabled: false` per tool (openhands-mcp.ts).
 * Goose, Cline, Droid and Cursor have none; the filter is their only layer.
 */
import type { AutonomyLevel } from "./types.js";

/** Every code-execution tool name starts with this. */
export const PLAYWRIGHT_CODE_TOOL_PREFIX = "browser_run_code";
/** The exact names, current one first, for harnesses that match no pattern. */
export const PLAYWRIGHT_CODE_TOOL_NAMES: readonly string[] = ["browser_run_code_unsafe", "browser_run_code"];

/** Whether a tool runs caller-supplied code in the server's own process. */
export function isPlaywrightCodeTool(name: string): boolean {
  return name.startsWith(PLAYWRIGHT_CODE_TOOL_PREFIX);
}

/** Whether a launch at this level must not offer the code-execution
 * tools: every level except `medium` and `high`, an unstated one included. */
export function deniesPlaywrightCodeTools(autonomy: AutonomyLevel | undefined): boolean {
  return autonomy !== "medium" && autonomy !== "high";
}
