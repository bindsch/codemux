import { supported } from "./features.js";

/** Experiment MCP on the harnesses whose evidence is the provider request
 * itself, read through codemux's provider capture
 * (src/experiment-chat-run.ts): Droid, OpenHands and Goose. */

const DROID =
  "Requires the provider override and accept_harness_schema droid-tool-search. The probe server rides the private brand home's mcp.json as an HTTP entry for the loopback relay, " +
  "and codemux reads every chat-completions request between Droid and the override endpoint: the tool list, each loaded tool's schema, each call and each result. " +
  "Droid gives the model a server tool only after the model loads it through Droid's own ToolSearch tool, which stays in the request. " +
  "The Droid child runs --auto low, because Droid allows no MCP call below it, with a tool list of ToolSearch and the server's tools only. ";

const OPENHANDS =
  "Requires accept_harness_schema openhands-action-schema and accept_harness_prefix openhands-tool-header. The probe server rides the private persistence directory's mcp.json as an HTTP entry for the loopback relay, " +
  "the planted agent settings keep the server's tools alone, and codemux reads every chat-completions request between OpenHands and the override endpoint, since the SDK's own logger removes the tool list. " +
  "OpenHands rebuilds each input schema: it drops enum and every other constraint and adds security_risk and summary. The recording states what was dropped from each tool (openhands_schema_allowance). ";

const GOOSE =
  "Override route only. A Goose experiment needs --hermetic, and a hermetic Goose run has no provider but the override, so no other route exists; without the override the run is refused with exit 64. " +
  "The probe server rides the run's own config.yaml as a streamable HTTP extension for the loopback relay, the same file declares Goose's platform extensions disabled, " +
  "and codemux reads every chat-completions request between Goose and the override endpoint: the tool list, each schema, each call and each result. A request that carries any tool but the server's fails the run. " +
  "The server's tools reach the model as <name>__<tool>, with the spec name in lowercase letters, digits and underscores. " +
  "The Goose child runs in auto mode, because Goose in chat mode, which read-only autonomy maps to, skips every tool call; scode stays read-only. " +
  "The live runs below used a stand-in endpoint on loopback, not a model: it logs each request, answers a prompt that asks for the tool with a call to the tool the request names, repeats a tool result as the reply, " +
  "repeats a planted code word it finds in the system prompt, and answers OK otherwise. They prove what Goose sends and that codemux records the delivery, not how a real model behaves. ";

export const EXPERIMENT_CHAT = {
  gooseRun: supported("tests/goose-experiment-run.test.ts", GOOSE +
    "Live on 2026-12-11, Linux, scode 0.7.0, Goose 1.50.1, through the provider override on the stand-in endpoint: codemux run -a goose --cwd <dir> --hermetic --tools none --sandbox --auto read-only --experiment-mcp <spec> --result-json exited 0 with \"content\":\"CODEMUX-MCP-RESULT-8B73E209\". " +
    "Goose sent GET /models, one chat request without tools, and two with tools; both carried the one tool gateecho__bash with the server's description and input schema unchanged, and the second carried {role:tool, content:CODEMUX-MCP-RESULT-8B73E209} for the call. " +
    "The recording holds goose_inventory with model_bound_tools [gateecho__bash], one model_tool_result (output CODEMUX-MCP-RESULT-8B73E209, evidence_boundary captured-provider-request), one result_comparison (equal true, harness goose), and run_end with calls_delivered 1 and no error. " +
    "The release gate's probe G (bun scripts/live-gate.ts --only goose --probe G) passed on the same endpoint. " +
    "Three variants on the same day: with read-only autonomy's chat mode the tool result was Goose's own \"tool call was skipped in goose chat mode\" text and the run failed with call_id_unresolved; " +
    "with the file at config/goose/config.yaml alone Goose never contacted the relay; without the disabled platform entries Goose ended after its banner, before any model request (two of two runs)."),
  gooseCheck: supported("tests/goose-experiment-run.test.ts", GOOSE +
    "The check's control is not hermetic: its config.yaml is planted in the check's scratch configuration home, beside the planted .goosehints. " +
    "Live on 2026-12-11, Linux, scode 0.7.0, Goose 1.50.1, through the provider override on the stand-in endpoint: codemux check -a goose --hermetic --tools none --experiment-mcp <spec> printed HERMETIC goose: OK and exited 0; " +
    "the control printed \"planted code word reached the model, as expected\", and both recordings hold goose_inventory with model_bound_tools [gateecho__bash] and end without an error. " +
    "Before this route existed the control was refused with exit 64, so the check could not pass."),
  droidRun: supported("tests/droid-experiment-run.test.ts", DROID + "Live on 2026-12-11, Linux, scode 0.7.0, Droid 0.221.0, through the provider override on a GLM 5.3 endpoint: the model loaded gateEcho___bash through ToolSearch, called it, and answered with the server's result text; the captured requests carried ToolSearch and that tool only, and the recording ended without an error. A second run passed with a server tool that has no readOnlyHint."),
  droidCheck: supported("tests/droid-experiment-run.test.ts", DROID + "Live on 2026-12-11, Linux, scode 0.7.0, Droid 0.221.0, through the provider override on a GLM 5.3 endpoint: check --hermetic --tools none --experiment-mcp printed HERMETIC droid: OK, the control revealed the planted code word, and both recordings show the server tool offered for loading and end without an error."),
  openhandsRun: supported("tests/openhands-experiment-run.test.ts", OPENHANDS + "Live on 2026-12-11, Linux, scode 0.7.0, OpenHands 1.16.0, through the provider override on a GLM 5.3 endpoint, against a server tool with an enum property: the model called the tool and answered with the server's result text; the captured requests carried the rebuilt schema and no other tool, and the recording lists properties.command.enum as dropped and ends without an error."),
  openhandsCheck: supported("tests/openhands-experiment-run.test.ts", OPENHANDS + "Live on 2026-12-11, Linux, scode 0.7.0, OpenHands 1.16.0, through the provider override on a GLM 5.3 endpoint: check --hermetic --tools none --experiment-mcp printed HERMETIC openhands: OK, the control revealed the planted code word, and both recordings carry the server tool and end without an error."),
} as const;
