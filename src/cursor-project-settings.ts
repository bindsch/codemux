/**
 * `--experiment-project-settings` for Cursor (cursor-agent 2026.12.10,
 * live 2026-12-13).
 *
 * The private HOME of a hermetic launch (src/cursor-hermetic.ts) keeps the
 * operator's own rules, commands, servers and permission file out. With
 * this flag the project's files are no longer hidden from the run
 * (src/hermetic-shadow.ts), so Cursor loads them as it natively does. The
 * permission source is the project's `.cursor/cli.json`: its
 * `permissions.allow` and `permissions.deny` lists (`Shell(...)`,
 * `Read(...)`, `Write(...)`, `Mcp(...)`) decide which tool calls a
 * headless run makes without a prompt and which it never makes.
 *
 * Rules of the mode:
 * - `--auto low` only. Low adds no flag, so a call the project does not
 *   allow is rejected and a call it allows runs: both rule lists are
 *   observable. Medium hands the decision to a server classifier and
 *   high (`--force`) allows everything not denied.
 * - The working directory is Cursor's project root: the nearest directory
 *   at or above it that holds `.git`, else the directory itself. A
 *   repository root above the working directory would make Cursor load
 *   that root's `.cursor` and every instruction file between the two.
 * - No directory above the working directory holds a name Cursor loads
 *   as project configuration (HERMETIC_SHADOW_NAMES.cursor). Live on
 *   2026-12-13 a fixture inside another checkout loaded four rules that
 *   were not its own. A home directory normally holds `.cursor`, so the
 *   fixture belongs outside it, as for the other harnesses of this flag.
 * - The project's hooks, servers, agents and plugins stay refused
 *   (src/project-safety.ts): they run code or start processes, which is
 *   not what this mode observes. `.cursor/cli.json` is the one file the
 *   mode lets through.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectSettingsRequest } from "./claude-project-settings.js";
import { assertCleanProjectAncestors } from "./cwd-project-settings.js";
import { HERMETIC_SHADOW_NAMES } from "./hermetic-shadow.js";
import { UsageRefusalError } from "./validation.js";

export function validateCursorProjectSettings(request: ProjectSettingsRequest): void {
  const refuse = (reason: string): never => { throw new UsageRefusalError(`--experiment-project-settings ${reason}`); };
  if (!request.hermetic) refuse("requires --hermetic");
  if (!request.sandbox) refuse("requires the scode sandbox");
  if (request.autonomy !== "low") {
    refuse("requires --auto low for cursor: medium hands each decision to a server classifier and high allows every call the project does not deny");
  }
  if (request.tools === "none") refuse("cannot be combined with --tools none");
  if (request.experimentMcp) refuse("cannot be combined with --experiment-mcp");
  const cwd = realpathSync(request.cwd);
  for (let directory = cwd; ; ) {
    if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false })) {
      if (directory !== cwd) refuse(`requires --cwd at the cursor project root: ${directory} holds .git, so Cursor would load its .cursor directory and the instruction files below it`);
      // cursor-agent 2026.12.23 tests `.git` with existsSync in some of its
      // root searches, which a link to nothing does not end: only an entry
      // that exists ends this one.
      if (existsSync(join(directory, ".git"))) break;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  assertCleanProjectAncestors("cursor", cwd, HERMETIC_SHADOW_NAMES.cursor!.names);
}

/** The validator's input from a run request, for the adapter's own gate. */
export function cursorProjectSettingsRequest(request: { agent: string; hermetic?: boolean; sandboxed?: boolean; cwd?: string;
  autonomy?: string; tools?: string; experimentMcp?: string; passthroughEnv?: readonly string[] }): ProjectSettingsRequest {
  return { agent: request.agent, hermetic: request.hermetic === true, sandbox: request.sandboxed === true,
    autonomy: request.autonomy ?? "", cwd: request.cwd ?? process.cwd(), tools: request.tools,
    experimentMcp: request.experimentMcp, passthroughEnv: request.passthroughEnv };
}
