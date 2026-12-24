import { HERMETIC_CHECK_CHANNELS, type HermeticAgentId, type HermeticCheckChannel } from "../hermetic-check-channels.js";
import { METER_SERVED_AGENTS } from "../provider-meter/route.js";
import type { AgentId } from "../types.js";
import { limitation, supported, type FeatureState, type ParityTest } from "./features.js";

/** The instruction-channel table owns paired-check applicability, separately from runs. */
export function hermeticCheckDeclaration(agent: AgentId, test: ParityTest): FeatureState {
  if (!Object.hasOwn(HERMETIC_CHECK_CHANNELS, agent)) {
    return limitation(
      `OPEN: ${agent} has no hermetic instruction-check channel; the current refusal has no evidence excluding every harness carrier.`,
      "2026-11-09: src/hermetic-check-channels.ts; src/check-hermetic-plan.ts assertHermeticCheckSupported",
      `${agent} does not support a hermetic instruction check`, test
    );
  }
  const channel = HERMETIC_CHECK_CHANNELS[agent as HermeticAgentId] as HermeticCheckChannel;
  if (channel.kind === "channel") return supported(test);
  // A limitation-kind entry carries its own closed reason: its evidence is
  // the dated upstream proof (the channel cannot be opened for a control
  // run), and the refusal is the check's own gate, verbatim. The entry's
  // reason reaches the operator unchanged through
  // assertHermeticCheckSupported's throw, so the declaration and the
  // runtime message cannot drift.
  return limitation(
    channel.reason,
    channel.evidence,
    `check --hermetic cannot run for ${agent}`, test
  );
}

/** A context cap the harness cannot carry, kept by codemux's provider meter on run and check. */
export const METER_CONTEXT_CAP = supported("tests/provider-meter-launch.test.ts",
  "Kept by codemux's provider meter on run and check, not by the harness: a request whose prompt is estimated above the cap is refused before it is sent, and a prompt the provider counts above the cap fails the run with failure_code context-cap-exceeded. The harness does not compact to the cap. Sessions and the TUI are recorded in session.provider-override.max-output-tokens and tui.provider-override.max-output-tokens.");
/** An output cap the harness cannot carry, applied by codemux's provider meter on run and check. */
export const METER_OUTPUT_CAP = supported("tests/provider-meter-launch.test.ts",
  "Applied by codemux's provider meter on run and check: it lowers the output-token field of each model request to the cap, and the provider enforces it. Sessions and the TUI are recorded in session.provider-override.max-output-tokens and tui.provider-override.max-output-tokens.");

const meterLive = (harness: string) =>
  `Live on 2026-12-09, Linux, ${harness}: a run through the meter on a GLM 5.3 endpoint reported served_model glm-5.3.`;
/** What was run live through the meter, per harness. */
const METER_LIVE: Partial<Record<AgentId, string>> = {
  aider: "Live on 2026-12-10, Linux, Aider 0.86.2: a --result-json run through the meter on a GLM 5.3 endpoint reported served_model glm-5.3.",
  cline: meterLive("Cline 3.0.74"), droid: meterLive("Droid 0.221.0"), opencode: meterLive("OpenCode 1.19.5"),
  openhands: meterLive("OpenHands 1.16.0"), qwen: meterLive("Qwen 0.24.0"),
  codex: "Live on 2026-12-09, macOS, Codex 0.172.0: a run through the meter on a loopback stand-in endpoint reported the model that endpoint named.",
  kimi: "Live on 2026-12-09, macOS, Kimi 2.9.1: a run through the meter on a GLM 5.3 endpoint reported served_model glm-5.3.",
};

/** Probe H needs every prerequisite; output model evidence alone is
 * insufficient. The evidence is the harness's own where it has any; on an
 * override run of a harness that has none, codemux's provider meter reads
 * the model the endpoint names (src/provider-meter/). */
export function providerEvidenceCheck(agent: AgentId, row: Record<
  "run.provider-override" | "run.result-json" | "run.served-model-evidence", FeatureState
>): FeatureState {
  for (const feature of ["run.provider-override", "run.result-json"] as const) {
    if (row[feature].state === "harness-limitation") return row[feature];
  }
  if (row["run.served-model-evidence"].state === "harness-limitation" && METER_SERVED_AGENTS.has(agent)) {
    return supported("tests/provider-meter-launch.test.ts",
      `On an override run codemux's provider meter, a loopback forwarder, reads the model the endpoint names in its responses. Not available under --sandbox-no-net, --sandbox-provider-net, or --sandbox-trust untrusted, where served_model stays null. ${METER_LIVE[agent] ?? ""}`.trim());
  }
  return row["run.served-model-evidence"];
}
