/**
 * The project files of each `--experiment-project-settings` harness that
 * can run a command the repository chooses, and the files that can only
 * name an endpoint or a credential.
 *
 * One table for every harness that accepts the flag
 * (PROJECT_SETTINGS_AGENTS), so the key rule of
 * src/project-command-keys.ts is the same rule everywhere (review 20).
 * The entries are codemux's own knowledge of each harness: the names its
 * plain and hermetic runs refuse as repository executable configuration
 * (src/project-safety.ts), the names the flag's ancestor refusals list
 * (src/cwd-project-settings.ts), and the per-harness project-settings
 * modules. Where codemux knows a file's keys, only the keys that are not
 * known to be free of commands and endpoints count. Where it does not
 * know them, the file or directory counts as soon as it sets anything:
 * that is the conservative reading, and it is stated per harness below.
 *
 * A source that is present needs a launch whose provider key the meter
 * holds. A redirect file is refused on every launch, as Qwen's
 * environment files are (src/qwen-project-settings.ts).
 */
import { join } from "node:path";
import type { AgentId } from "./types.js";

export type ProjectCommandSource =
  /** A settings file. `keys`: the only keys that count. `safe`: every key
   * but these counts. Neither: every key counts. A file codemux cannot
   * parse (`format` absent, or a parse failure) counts when it is not empty. */
  | { file: string; format?: "json" | "yaml"; keys?: readonly string[]; safe?: readonly string[]; follow?: boolean }
  /** A directory: every entry in it counts, except the names in `except`. */
  | { directory: string; except?: readonly string[] };

const file = (path: string, format?: "json" | "yaml", safe?: readonly string[]): ProjectCommandSource =>
  ({ file: path, ...(format === undefined ? {} : { format }), ...(safe === undefined ? {} : { safe }) });
const directory = (path: string, except?: readonly string[]): ProjectCommandSource => ({ directory: path, ...(except === undefined ? {} : { except }) });

/** Claude Code project settings: permission rules run nothing. Every
 * other key counts: `hooks` runs commands, `env` sets the environment of
 * the harness (an endpoint among it), and codemux keeps no list of the
 * rest (helpers, the status line, plugins). */
const CLAUDE_SOURCES: readonly ProjectCommandSource[] = [
  file(join(".claude", "settings.json"), "json", ["$schema", "permissions"]),
  file(join(".claude", "settings.local.json"), "json", ["$schema", "permissions"]),
];

/** OpenCode: permission rules and instruction file names run nothing
 * (docs/isolation.md). Every other key counts (`mcp`, `plugin`,
 * `provider`, `command`, `formatter`, `lsp`), and so do the plugin, tool,
 * agent and mode directories and the package file. */
const OPENCODE_SAFE = ["$schema", "permission", "instructions"] as const;

export const PROJECT_COMMAND_SOURCES: Readonly<Record<string, readonly ProjectCommandSource[]>> = {
  claude: CLAUDE_SOURCES,
  zai: CLAUDE_SOURCES,
  opencode: [
    file("opencode.json", "json", OPENCODE_SAFE), file("opencode.jsonc", "json", OPENCODE_SAFE),
    file(join(".opencode", "opencode.json"), "json", OPENCODE_SAFE), file(join(".opencode", "opencode.jsonc"), "json", OPENCODE_SAFE),
    file(join(".opencode", "package.json"), "json"),
    ...["agent", "agents", "mode", "modes", "plugin", "plugins", "tool", "tools"].map((name) => directory(join(".opencode", name))),
  ],
  // Copilot: codemux knows no key of these files to be free of commands.
  copilot: [
    file(".mcp.json", "json"), file(join(".github", "mcp.json"), "json"),
    file(join(".github", "copilot", "settings.json"), "json"), file(join(".github", "copilot", "settings.local.json"), "json"),
    file(join(".claude", "settings.json"), "json"), file(join(".claude", "settings.local.json"), "json"),
    directory(join(".github", "hooks")), directory(join(".github", "agents")), directory(join(".claude", "agents")),
  ],
  // Gemini: the policy directory holds allow and deny rules. Every key
  // of the settings file counts (hooks, MCP servers, tool commands), and
  // every other entry of `.gemini` (extensions, commands, skills).
  gemini: [file(join(".gemini", "settings.json"), "json"), directory(".gemini", ["settings.json", "policies", ".env"])],
  // Kimi: the MCP files, the project config and workspace tables, and the agent, skill and MCP directories.
  kimi: [
    file(join(".kimi-code", "mcp.json"), "json"), file(".mcp.json", "json"),
    file(join(".kimi-code", "config.toml")), file(join(".kimi-code", "local.toml")),
    directory(join(".kimi-code", "agents")), directory(join(".kimi-code", "skills")), directory(join(".kimi-code", "mcp")),
  ],
  openhands: [
    file(join(".openhands", "hooks.json"), "json"),
    ...["agents", "hooks", "microagents", "plugins", "profiles", "skills"].map((name) => directory(join(".openhands", name))),
  ],
  // Codex: a project config layer can set hooks, MCP servers and a model provider; codemux does not read its keys here.
  codex: [file(join(".codex", "config.toml")), directory(join(".codex", "rules"))],
  cline: [
    file(join(".cline", "mcp.json"), "json"), file(join(".cline", "settings.json"), "json"),
    directory(join(".cline", "hooks")), directory(join(".cline", "plugins")), directory(join(".clinerules", "hooks")),
  ],
  droid: [
    file(join(".factory", "hooks.json"), "json"), file(join(".factory", "mcp.json"), "json"),
    file(join(".factory", "settings.json"), "json"), file(join(".factory", "settings.local.json"), "json"),
    directory(join(".factory", "droids")), directory(join(".factory", "hooks")), directory(join(".factory", "plugins")),
  ],
  // Goose: its project config names extensions (commands) and the
  // provider; recipes and agents sit in the other directories.
  goose: [directory(".goose"), directory(".agents"), directory(join(".claude", "agents"))],
  // Antigravity: the manifests, hooks and plugin trees its binary reads.
  // `.agents/teamwork` is its own orchestration state.
  agy: [
    ...["skills.json", "rules.json", "plugins.json", "agents.json", "hooks.json"].map((name) => file(join(".agents", name), "json")),
    ...["skills", "rules", "plugins", "agents", "workflows"].map((name) => directory(join(".agents", name))),
    directory(join(".gemini", "config")),
  ],
  // Pi: project extensions are code, and codemux keeps no list of the settings keys of `.pi`.
  pi: [directory(".pi"), directory(".agents")],
  // Qwen: the command keys of its settings file, read in qwen 0.24.0
  // (src/project-command-keys.ts). Whether qwen runs anything from the
  // other entries of `.qwen` (extensions, commands) is not known to
  // codemux, so they count.
  qwen: [
    { file: join(".qwen", "settings.json"), format: "json", follow: true,
      keys: ["hooks", "mcpServers", "mcp.serverCommand", "tools.callCommand", "tools.discoveryCommand", "tools.shell", "ui.statusLine"] },
    directory(".qwen", ["settings.json", ".env"]),
  ],
  // Cursor: the permission lists of its project file run nothing, and
  // codemux keeps no list of that file's other keys, so they count. The
  // hook, server, agent and plugin names are refused on every Cursor
  // launch, this mode included (src/project-safety.ts); they are listed so
  // the key rule names them too.
  cursor: [
    file(join(".cursor", "cli.json"), "json", ["version", "permissions"]),
    file(join(".cursor", "hooks.json"), "json"), file(join(".cursor", "mcp.json"), "json"),
    directory(join(".cursor", "hooks")), directory(join(".cursor", "plugins")), directory(join(".cursor", "agents")),
  ],
  // Aider reads no project file itself under the flag; codemux passes these two keys on.
  aider: [{ file: ".aider.conf.yml", format: "yaml", keys: ["lint-cmd", "test-cmd"] }],
} satisfies Partial<Record<AgentId, readonly ProjectCommandSource[]>>;

/** Harnesses that load the sources above from every directory between
 * the project root (the nearest `.git` ancestor) and the working
 * directory, so the key rule reads each of them (review 25). Codex adds a
 * config layer per `.codex` directory on that walk, all under the root's
 * one trust entry (codex-project-settings.ts). Kimi reads its skills,
 * agents, `.mcp.json` and workspace table at the root
 * (kimi-project-settings.ts). */
export const PROJECT_ROOT_WALK_AGENTS: ReadonlySet<string> = new Set<AgentId>(["codex", "kimi"]);

/** Project files that can only name an endpoint, a proxy or a credential
 * for the harness. Refused on every launch under the flag. Qwen's own
 * files are refused by src/qwen-project-settings.ts with the same rule. */
export const PROJECT_REDIRECT_FILES: Readonly<Record<string, readonly string[]>> = {
  // Antigravity and the Gemini CLI load `.gemini/.env` into their
  // environment: GOOGLE_GEMINI_BASE_URL there moves the endpoint.
  agy: [join(".gemini", ".env")],
  gemini: [join(".gemini", ".env")],
} satisfies Partial<Record<AgentId, readonly string[]>>;
