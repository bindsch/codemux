/**
 * `--experiment-project-settings` for the harnesses whose hermetic mode is
 * a private home plus a clean working directory (droid, goose, agy, pi, qwen):
 * the private home keeps the operator's instructions, skills, hooks and
 * settings out, and the flag lifts only the clean-directory rule, so the
 * repository's own project files load in their place. Nothing is planted
 * or rewritten; the harness reads the working directory as it natively
 * does.
 *
 * Each of these harnesses also reads the same names from directories above
 * the working directory, so every strict ancestor up to the filesystem
 * root must be free of them: a fixture under a home that carries an
 * AGENTS.md is refused, as for claude and opencode.
 */
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertQwenProjectSettingsSafe } from "./qwen-project-settings.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";

/** The project names each harness loads from the working directory (the
 * hermetic clean-directory lists of the adapters; pi's are its context
 * files and its project directory). */
export const CWD_PROJECT_NAMES = {
  droid: ["CLAUDE.md", "Claude.md", "AGENTS.md", "Agents.md", "agents.md", ".factory", ".factory-dev", ".agents", ".agent"],
  goose: [".goosehints", "AGENTS.md"],
  agy: ["GEMINI.md", "AGENTS.md", ".agents"],
  pi: ["AGENTS.md", "CLAUDE.md", ".pi"],
  qwen: ["QWEN.md", "AGENTS.md", ".qwen"],
} as const satisfies Record<string, readonly string[]>;

/** Further names each harness reads as project configuration, which the
 * adapters' repository-executable-configuration checks refuse outside this
 * mode. The mode skips those checks for the working directory, so every
 * directory above it is checked for these names too. From the installed
 * harnesses, read 2026-12-09:
 * - goose 1.50.1 binary strings: `.goose/config.yaml` and `.yml`
 *   (project-safety.ts), `.goose/recipes`, `.agents/recipes`,
 *   `.goose/agents`, `.claude/agents`, `.agents/agents`;
 * - agy: `.gemini/.env` and the `.gemini/config` tree (project-safety.ts,
 *   AGY_EXECUTABLE_CONFIG_*); `.agents` is already a project name;
 * - pi 0.85.1 dist/core: `.agents/skills`, beside `.pi`;
 * - qwen 0.24.0 chunk-UVMU7DDP.js findEnvFiles: `.env` and `.qwen/.env`
 *   in every directory from the working directory up;
 * - droid 0.221.0: everything it reads sits under `.factory`,
 *   `.factory-dev`, `.agents`, or `.agent`, which are project names. */
export const CWD_ANCESTOR_ONLY_NAMES = {
  droid: [],
  goose: [".goose", ".agents", join(".claude", "agents")],
  agy: [join(".gemini", ".env"), join(".gemini", "config")],
  pi: [".agents"],
  qwen: [".env"],
} as const satisfies Record<keyof typeof CWD_PROJECT_NAMES, readonly string[]>;

/** Every name refused in a directory above the working directory. */
export function ancestorProjectNames(agent: keyof typeof CWD_PROJECT_NAMES): string[] {
  return [...new Set([...CWD_PROJECT_NAMES[agent], ...CWD_ANCESTOR_ONLY_NAMES[agent]])];
}

export type CwdProjectSettingsAgent = keyof typeof CWD_PROJECT_NAMES;
export const CWD_PROJECT_SETTINGS_AGENTS = Object.keys(CWD_PROJECT_NAMES) as CwdProjectSettingsAgent[];

export function isCwdProjectSettingsAgent(agent: string): agent is CwdProjectSettingsAgent {
  return Object.hasOwn(CWD_PROJECT_NAMES, agent);
}

export interface CwdProjectSettingsRequest {
  agent: string;
  hermetic: boolean;
  sandbox: boolean;
  cwd: string;
  tools?: string;
  experimentMcp?: unknown;
}

type Lstat = (path: string, options: { throwIfNoEntry: false }) => unknown;

/** Refuses when a directory strictly above `cwd` carries one of `names`,
 * as a file, a directory, or a link (a dangling one included). */
export function assertCleanProjectAncestors(agent: string, cwd: string, names: readonly string[], lstat: Lstat = lstatSync): void {
  for (let directory = dirname(cwd); ; directory = dirname(directory)) {
    for (const name of names) {
      const path = join(directory, name);
      if (lstat(path, { throwIfNoEntry: false })) {
        throw new UsageRefusalError(
          `--experiment-project-settings refuses a working directory below ${path}: ${agent} loads it as project configuration from every ancestor; place the fixture outside that tree`
        );
      }
    }
    if (dirname(directory) === directory) return;
  }
}

export function validateCwdProjectSettings(request: CwdProjectSettingsRequest, lstat: Lstat = lstatSync): void {
  const refuse = (message: string): never => {
    throw new UsageRefusalError(`--experiment-project-settings ${message}`);
  };
  if (!isCwdProjectSettingsAgent(request.agent)) refuse(`has no working-directory mapping for ${request.agent}`);
  if (!request.hermetic) refuse("requires --hermetic");
  if (!request.sandbox) refuse("requires the scode sandbox");
  if (request.tools === "none") refuse("cannot be combined with --tools none");
  if (request.experimentMcp) refuse("cannot be combined with --experiment-mcp");
  assertCleanProjectAncestors(request.agent, request.cwd, ancestorProjectNames(request.agent as CwdProjectSettingsAgent), lstat);
  // Qwen's project files can name the endpoint its key is sent to (src/qwen-project-settings.ts).
  if (request.agent === "qwen") assertQwenProjectSettingsSafe(request.cwd);
}

/** The validator's input from a run request, for the adapters' own gate:
 * a programmatic caller that skips the CLI meets the same refusals. */
export function cwdProjectSettingsRequest(request: {
  agent: string; hermetic?: boolean; sandboxed?: boolean; cwd?: string; tools?: string; experimentMcp?: unknown;
}): CwdProjectSettingsRequest {
  return {
    agent: request.agent, hermetic: request.hermetic === true, sandbox: request.sandboxed === true,
    cwd: validateWorkingDirectory(request.cwd) ?? process.cwd(), tools: request.tools, experimentMcp: request.experimentMcp,
  };
}
