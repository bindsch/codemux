import { EVENTS_COVERAGE } from "../events-out-coverage.js";
import { AGENT_IDS, type AgentId } from "../types.js";
import { UNPROVEN_CARRIERS } from "../unproven-carriers.js";
import { limitation, supported, type FeatureState } from "./features.js";
import { gap, type NarrowCell } from "./narrow-features.js";

/** The refusal an unproven harness gives (src/events-out-gate.ts). */
export const EVENTS_OUT_REFUSAL = "--events-out is not supported for";
const TEST = "tests/events-out-harnesses.test.ts";
const unproven = (agent: AgentId): boolean => Object.hasOwn(UNPROVEN_CARRIERS["run.events-out"], agent);

/** Where and when a live run through codemux showed the two files of each harness. */
const STAND_IN = "Live on 2026-12-24 (Linux, scode 0.7.0, provider override on a loopback stand-in provider that answers with one tool call, then text): exit 0, and the normalized file held message, tool_call and tool_result lines.";
const OWN_LOGIN = "Live on 2026-12-24 (Linux, scode 0.7.0, the harness's own login): exit 0, and the normalized file held message, tool_call and tool_result lines.";
const MAC_LOGIN = (version: string): string =>
  `Live on 2026-12-24 (macOS, scode 0.7.2, ${version}, the harness's own login, --auto medium, once plain and once with --hermetic): exit 0 both times, and the normalized file held message, tool_call and tool_result lines.`;
export const EVENTS_LIVE:Partial<Record<AgentId, string>> = {
  aider: "Live on 2026-12-24 (Linux, scode 0.7.0, Aider 0.86.2 through the provider override on a local endpoint): exit 0, 13 output lines and the answer as one message.",
  cline: STAND_IN, copilot: STAND_IN, droid: STAND_IN, gemini: STAND_IN, goose: STAND_IN, openhands: STAND_IN, pi: STAND_IN, qwen: STAND_IN, zai: STAND_IN,
  kimi: OWN_LOGIN, opencode: OWN_LOGIN,
  claude: `${MAC_LOGIN("Claude Code 2.1.337, model haiku")} A third run at --auto read-only with a question held a message and no tool line.`,
  cursor: `${MAC_LOGIN("Cursor 2026.12.23, model composer-2.5")} A write the harness denied in the first run is a tool_result with is_error true.`,
};

/** `run.events-out`: supported where a live run showed the files, a gap where none has. */
export function eventsOutCell(agent: AgentId): FeatureState {
  const coverage = EVENTS_COVERAGE[agent];
  if (!unproven(agent)) {
    return supported(TEST, `The native file is ${coverage.source}; the normalized file is ${coverage.contents}.${coverage.note === undefined ? "" : ` ${coverage.note}`}${EVENTS_LIVE[agent] === undefined ? "" : ` ${EVENTS_LIVE[agent]}`}`);
  }
  return limitation(
    "The recorder and this harness's line classifier are implemented and no live run through codemux has shown a message, a tool call and a tool result in their two files: on 2026-12-24 the Codex account and the Antigravity account were at their usage limits, and each run wrote both files and ended in the provider's refusal. " +
      "The launch is refused unless codemux's environment sets CODEMUX_TRY_UNPROVEN=1, which is how the live run is made (src/unproven-carriers.ts lists the command).",
    "Read on 2026-12-24: src/unproven-carriers.ts lists this harness under run.events-out; tests/events-out-cli.test.ts runs the refusal and the tried launch against a fake binary.",
    EVENTS_OUT_REFUSAL, TEST);
}

/** `run.events-out.tool-events`: the harnesses whose normalized file has no tool events, and the unproven ones. */
export const EVENTS_TOOL_EVENTS: NarrowCell = {
  means: "The normalized file of --events-out holds a tool_call and a tool_result event for the tools the harness ran.",
  gaps: [
    ...AGENT_IDS.filter((agent) => EVENTS_COVERAGE[agent].contents !== "full" && !unproven(agent)).map((agent) =>
      gap([agent], `${EVENTS_COVERAGE[agent].note ?? "The harness's stdout names no tool events."} The native file is ${EVENTS_COVERAGE[agent].source}.`,
        `"contents":"${EVENTS_COVERAGE[agent].contents}"`, "src/events-out-coverage.ts", `contents: "${EVENTS_COVERAGE[agent].contents}"`)),
    ...(AGENT_IDS.some(unproven) ? [gap(AGENT_IDS.filter(unproven),
      "The recorder is implemented for these harnesses and no live run has shown a tool_call and a tool_result line in their normalized file; the launch is refused unless codemux's environment sets CODEMUX_TRY_UNPROVEN=1 (src/unproven-carriers.ts).",
      EVENTS_OUT_REFUSAL, "src/events-out-gate.ts", EVENTS_OUT_REFUSAL)] : []),
  ],
};
