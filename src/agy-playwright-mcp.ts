/**
 * The Playwright MCP carrier for agy: the trust-checked stdio server
 * planted as the probe home's global MCP config.
 *
 * agy 1.5.3 has no argv MCP flag — the option table carries none — but
 * it resolves MCP servers from `~/.gemini/config/mcp_config.json`
 * ("Global Configuration: ~/.gemini/config/mcp_config.json (applies to
 * all …)", binary strings, read 2026-11-09; the `mcp` subcommands
 * "add, remove, list, enable, disable … managing MCP servers in your
 * user-level mcp_config.json" edit that same file, stdio and HTTP both).
 * Every sandboxed agy run already mints a private probe home
 * (src/adapters/agy.ts preparePrivateHome) whose HOME the launch
 * assigns, so the planted file is the ONLY mcp_config.json the run
 * resolves: per-run isolation without touching operator state.
 *
 * The server entry is the same trust-checked one the qwen run path
 * attaches through `--mcp-config` (buildPlaywrightSandboxMcp resolves
 * the binary and captures its identity for the spawn's re-stat), so the
 * two carriers cannot drift.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_SERVER, type PlaywrightSandboxMcp } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES, PLAYWRIGHT_CODE_TOOL_PREFIX } from "./playwright-code-tools.js";
import type { AutonomyLevel } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** The settings rule that lets a headless agy turn call the planted
 * server's tools: without it print mode turns the approval prompt into a
 * denial. The `mcp(<server>/*)` form is the one agy 1.5.25 matched live
 * for the experiment server (docs/experiment-mcp.md). */
export const AGY_PLAYWRIGHT_GRANT = `mcp(${PLAYWRIGHT_MCP_SERVER}/*)`;

/** The deny rules that go with the grant below medium: the grant covers
 * every tool of the server, and the code-execution tools are a shell by
 * another name (playwright-code-tools.ts). The pattern and the exact
 * names are both written, in the grant's own `mcp(<server>/<tool>)` form. */
export function agyPlaywrightDenies(autonomy: AutonomyLevel | undefined): string[] {
  if (!deniesPlaywrightCodeTools(autonomy)) return [];
  return [`${PLAYWRIGHT_CODE_TOOL_PREFIX}*`, ...PLAYWRIGHT_CODE_TOOL_NAMES].map((tool) => `mcp(${PLAYWRIGHT_MCP_SERVER}/${tool})`);
}

/** The operator's own servers, to keep beside the planted one. A missing
 * file is no servers; anything unreadable or malformed refuses, since a
 * launch that silently dropped the operator's servers would differ from
 * the plain launch it stands for. */
function operatorServers(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readUtf8FileBounded(path, { maxBytes: 1024 * 1024, label: path });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new UsageRefusalError(`cannot read agy MCP configuration: ${path}`);
  }
  // agy itself creates the file empty (seen live with 1.5.25): no servers.
  if (text.trim() === "") return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new UsageRefusalError(`cannot read agy MCP configuration: ${path}`); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageRefusalError(`invalid agy MCP configuration: ${path}`);
  }
  const servers = (parsed as { mcpServers?: unknown }).mcpServers ?? {};
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
    throw new UsageRefusalError(`invalid agy MCP configuration: ${path}`);
  }
  return servers as Record<string, unknown>;
}

/** The config's directory inside a probe home: the global config path
 * agy resolves under HOME. */
export function agyMcpConfigPath(probeHome: string): string {
  return join(probeHome, ".gemini", "config", "mcp_config.json");
}

/**
 * Plants the Playwright server entry in the probe home's global MCP
 * config. Throws (never returns a half-written home) when the
 * playwright-mcp binary is absent or fails the trust check — the same
 * refusal the argv carriers raise. `flag: "wx"` so a reused home with an
 * existing config fails loudly instead of merging silently.
 */
export function plantAgyPlaywrightMcpConfig(
  probeHome: string,
  options: { pathEnv: string; forbiddenRoot: string; printOnly?: boolean; operatorConfig?: string; autonomy?: AutonomyLevel | undefined }
): { path: string; check: PlaywrightSandboxMcp["check"] } {
  const built = buildPlaywrightSandboxMcp(true, {
    enabled: true,
    pathEnv: options.pathEnv,
    forbiddenRoot: options.forbiddenRoot,
    // Below medium the entry's command is codemux's tool filter (playwright-code-filter.ts).
    autonomy: options.autonomy,
  });
  const config = built.args[built.args.indexOf("--mcp-config") + 1];
  if (typeof config !== "string") throw new Error("playwright MCP config argument is missing");
  const path = agyMcpConfigPath(probeHome);
  // The planted entry is assigned last, so an operator server of the same
  // name never replaces the trust-checked one.
  const planted = (JSON.parse(config) as { mcpServers: Record<string, unknown> }).mcpServers;
  const servers = new Map<string, unknown>([
    ...Object.entries(options.operatorConfig === undefined ? {} : operatorServers(options.operatorConfig)),
    ...Object.entries(planted),
  ]);
  const merged = JSON.stringify({ mcpServers: Object.fromEntries(servers) });
  if (!options.printOnly) {
    mkdirSync(join(probeHome, ".gemini", "config"), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${merged}\n`, { mode: 0o600, flag: "wx" });
  }
  return { path, check: built.check };
}
