import type { AgentId } from "../types.js";
import { gap, type NarrowCell, type NarrowGap } from "./narrow-features.js";

/** Web fetch and web search per harness and autonomy level, as live runs
 * through codemux showed them (probes of 2026-12-24).
 *
 * A harness is `works` at a level only where a run at that level made a
 * web tool call that returned content. Everything else is a gap, and the
 * reason says what is known: the call was denied, the harness offers no
 * such tool, nobody has probed it, or the probe could not run. "Not
 * probed" is a gap, not a pass. */
export const WEB_LEVELS = ["read-only", "low", "medium", "high"] as const;
export const WEB_TOOLS = ["fetch", "search"] as const;
export type WebLevel = (typeof WEB_LEVELS)[number];
export type WebTool = (typeof WEB_TOOLS)[number];
export type WebAccessFeature = `run.web-${WebTool}.${WebLevel}`;
export const WEB_ACCESS_FEATURES = WEB_TOOLS.flatMap((tool) => WEB_LEVELS.map((level) => `run.web-${tool}.${level}` as WebAccessFeature));

export type WebState = "works" | "denied" | "no-tool" | "not-probed" | "setup";
export interface WebAccess { state: WebState; text: string }

/** What a caller reads in the gap's refusal column. */
export const WEB_GAP_LABEL: Readonly<Record<Exclude<WebState, "works">, string>> = {
  denied: "denied by the harness's approval gate",
  "no-tool": "no such tool",
  "not-probed": "not probed",
  setup: "probe failed for setup reasons",
};

const works = (text: string): WebAccess => ({ state: "works", text });
const denied = (text: string): WebAccess => ({ state: "denied", text });
const noTool = (text: string): WebAccess => ({ state: "no-tool", text });
const notProbed = (text: string): WebAccess => ({ state: "not-probed", text });
const setup = (text: string): WebAccess => ({ state: "setup", text });

type PerLevel = Readonly<Record<WebLevel, WebAccess>>;
const levels = (readOnly: WebAccess, low: WebAccess, medium: WebAccess, high: WebAccess): PerLevel => ({ "read-only": readOnly, low, medium, high });
const every = (entry: WebAccess): PerLevel => levels(entry, entry, entry, entry);
const both = (entry: PerLevel): Readonly<Record<WebTool, PerLevel>> => ({ fetch: entry, search: entry });

const CURSOR_MEDIUM = denied("At medium Cursor asks for approval of each web call, and a headless run has no one to answer: the call ended with {\"rejected\": {\"reason\": \"User Rejected\"}}. Only --force allows it, and --force also skips the review that defines medium.");
const CURSOR_LOW = (tool: string): WebAccess => works(`${tool} returned content, plain and hermetic. On an operator configuration with allow rules or MCP servers, low keeps Cursor's own flags and the web call is rejected (src/cursor-operator-rules.ts).`);
const CLAUDE_CLI = (tool: string): PerLevel => every(works(`${tool} returned content in a hermetic run at this level. A plain run was not probed: the operator's UserPromptSubmit hook cannot be read under the strict sandbox and blocks the prompt.`));
const NO_EVENTS = (agent: string): PerLevel => every(notProbed(`--events-out is not supported for ${agent} without CODEMUX_TRY_UNPROVEN=1, so a run's tool calls cannot be read. No probe ran.`));
const SETUP = (text: string): PerLevel => every(setup(text));
const STAND_IN = "Linux host, stand-in model, real network I/O";
const GEMINI = (tool: string): PerLevel => every(setup(`${tool} is offered and the call ran without a denial at this level (web_fetch at read-only and low needs the grant of src/gemini-policy.ts). Gemini's provider produces the result, and the provider of the probe was a stand-in, so no real content came back. No run on a Google login was made.`));

export const WEB_ACCESS: Readonly<Record<AgentId, Readonly<Record<WebTool, PerLevel>>>> = {
  cursor: {
    fetch: levels(works("webFetchToolCall returned the page text of https://example.com, plain and hermetic."), CURSOR_LOW("webFetchToolCall"), CURSOR_MEDIUM, works("webFetchToolCall returned the page text.")),
    search: levels(works("webSearchToolCall returned results in a hermetic run."), CURSOR_LOW("webSearchToolCall"), CURSOR_MEDIUM, works("webSearchToolCall returned results.")),
  },
  claude: { fetch: CLAUDE_CLI("WebFetch"), search: CLAUDE_CLI("WebSearch") },
  zai: { fetch: CLAUDE_CLI("WebFetch"), search: CLAUDE_CLI("WebSearch") },
  kimi: {
    fetch: every(works(`FetchURL returned the page text of https://example.com (${STAND_IN}; at high also on the Mac login).`)),
    search: every(works(`WebSearch returned results (${STAND_IN}; at high also on the Mac login).`)),
  },
  copilot: {
    fetch: every(works("web_fetch returned the page (Linux host, stand-in model), on a plain run and with --result-json. Below high this needs the URL grant codemux passes.")),
    search: every(noTool("The request offers 16 tools and no web search tool at this level; web_fetch is the only web tool.")),
  },
  gemini: { fetch: GEMINI("web_fetch"), search: GEMINI("google_web_search") },
  openhands: both(every(noTool("The request offers 7 tools at this level (terminal, file_editor, task_tracker, task, finish, think, invoke_skill) and no web tool."))),
  cline: {
    fetch: levels(works(`fetch_web_content returned the page (${STAND_IN}).`),
      denied("At low Cline asks for approval of each tool call, and a headless run has no terminal to ask on: {\"error\": \"Tool \\\"fetch_web_content\\\" requires approval in a TTY session\"}. Cline 3.0.77 has one approval switch for all tools (--auto-approve), so the fetch cannot be allowed alone."),
      works(`fetch_web_content returned the page (${STAND_IN}).`), works(`fetch_web_content returned the page (${STAND_IN}).`)),
    search: every(noTool("The request offers fetch_web_content and no web search tool at this level.")),
  },
  qwen: {
    fetch: every(works(`web_fetch returned 577 bytes from example.com (${STAND_IN}). Below high this needs the --allowed-tools grant of src/qwen-tools.ts.`)),
    search: every(noTool("tool_search loaded web_fetch and no web_search tool at this level; Qwen offers web_search only with a search provider configured, and the probe had none.")),
  },
  droid: both(SETUP("FetchUrl and WebSearch are loaded through ToolSearch and the calls ran without a denial at this level. Both failed with \"Failed to fetch URL content from the Factory API\": Droid's web tools run at Factory, and the probe's host has no Factory login.")),
  opencode: both(SETUP("No probe reached a tool call. On the Mac login OpenCode answered \"The usage limit has been reached\"; on the host it ended with exit 1 before any request under the strict sandbox.")),
  goose: both(SETUP("The host probe ended with exit 1 before any request: Goose's extension loading panicked on a temp path under the strict sandbox.")),
  pi: both(SETUP("The host probe ended with exit 1 before any request: Pi started on Node 20 under the strict sandbox.")),
  aider: both(every(noTool("Aider gives its model no tool calls: the model replies with edits only, at every level."))),
  codex: both(NO_EVENTS("codex")),
  agy: both(NO_EVENTS("agy")),
};

/** Cursor at `--auto low`, live on 2026-12-24 (base tree and this one, three
 * working directories): a file edit ended in `writePermissionDenied`. */
export const CURSOR_LOW_EDIT = "The levels were not compared across harnesses, and one difference is known: at low, which is documented as allowing edits in the working directory, a Cursor file edit ended in writePermissionDenied (\"Blocked by permissions configuration\") in three live runs, before and after the web allowlist. cursor-agent 2026.12.23 returns that block from its write check for a path its default protection covers or the operator's rules deny; which of the two applied was not established, and --no-sandbox is refused at low, so the sandbox was not ruled out.";

const FILE = "src/parity/reasons-web-access.ts";
const NAMES: Readonly<Record<WebTool, string>> = { fetch: "fetch a web page", search: "search the web" };

function cell(tool: WebTool, level: WebLevel): NarrowCell {
  const gaps: NarrowGap[] = [];
  for (const [agent, table] of Object.entries(WEB_ACCESS) as [AgentId, Readonly<Record<WebTool, PerLevel>>][]) {
    const entry = table[tool][level];
    if (entry.state !== "works") gaps.push(gap([agent], entry.text, WEB_GAP_LABEL[entry.state], FILE, WEB_GAP_LABEL[entry.state]));
  }
  return {
    means: `A run at --auto ${level} can ${NAMES[tool]}: a live run through codemux at that level made the tool call and it returned content.`,
    gaps,
  };
}

/** The eight cells `run.web-fetch.<level>` and `run.web-search.<level>`. */
export const WEB_ACCESS_NARROW = Object.fromEntries(WEB_TOOLS.flatMap((tool) =>
  WEB_LEVELS.map((level) => [`run.web-${tool}.${level}`, cell(tool, level)]))) as Readonly<Record<WebAccessFeature, NarrowCell>>;
