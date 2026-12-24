/**
 * Launch rules of a hermetic Cursor run (src/cursor-hermetic.ts).
 *
 * The private HOME closes the user-level channels. The project channels
 * stay: Cursor loads `.cursor` (rules, commands, skills, agents, hooks,
 * servers), `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.cursorrules`
 * and the skills of `.claude`, `.codex`, `.grok` and `.agents` from the
 * working directory up to the project root, and nested rule files below
 * it, with no flag that stops it (`--disable-project-configs` covers
 * `.cursor/cli.json` only). Inside scode those files are hidden from the
 * run (src/hermetic-shadow.ts). Without the sandbox the run needs a
 * directory named with --cwd that holds none of them.
 */
import { hermeticShadowPaths, shadowsHermeticInstructions } from "./hermetic-shadow.js";
import type { RunRequest } from "./types.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";

/** Names a hermetic launch assigns itself; a passthrough would fight it. */
const OWNED_ENV = ["HOME", "CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR", "CURSOR_AUTH_TOKEN", "AGENT_CLI_CREDENTIAL_STORE"];

export function assertCursorHermeticRequest(request: RunRequest): void {
  if (!request.hermetic) return;
  const owned = OWNED_ENV.find((name) => request.passthroughEnv?.includes(name));
  if (owned !== undefined) throw new UsageRefusalError(`cursor --hermetic owns ${owned}; remove --pass-env ${owned}`);
  // The project-settings mode loads the project's files on purpose.
  if (request.experimentProjectSettings || shadowsHermeticInstructions(request)) return;
  if (request.cwd === undefined) throw new UsageRefusalError("cursor --hermetic requires the sandbox (-s), or an explicit --cwd owned by this run");
  const cwd = validateWorkingDirectory(request.cwd) ?? process.cwd();
  const [found] = hermeticShadowPaths("cursor", cwd);
  if (found !== undefined) {
    throw new UsageRefusalError(`cursor --hermetic without the sandbox refuses project customization: ${found}; ` +
      "run with -s, which hides it, or use a clean --cwd");
  }
}
