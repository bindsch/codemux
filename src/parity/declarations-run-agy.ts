// Antigravity's independent run and check declarations, one block of
// RUN_BASE (declarations-run.ts). Extracted without change (file-size split).
import { ANSWER_COMPLETE } from "./reasons-run-answer.js";
import { DEFAULT_ROUTE_CELLS } from "./reasons-default-route.js";
import { STRICT_SUPPORTED } from "./reasons-strict.js";
import { W2_RUN_LIMITATIONS } from "./reasons-run-w2.js";
import { playwrightNote, supported } from "./features.js";
import { hermeticCheckDeclaration } from "./reasons-run-check.js";
import { eventsOutCell } from "./reasons-run-events.js";

export const AGY_RUN_BASE = {
  "run.sandbox-strict": STRICT_SUPPORTED.agy.run, "check.sandbox-strict": STRICT_SUPPORTED.agy.check,
  "run.empty-answer-fails": supported("tests/result-empty.test.ts"),
  "run.answer-complete": ANSWER_COMPLETE.agy,
  "run.model": supported("tests/new-adapters.test.ts"),
  "run.autonomy.all-four": supported("tests/autonomy.test.ts"),
  "run.effort": supported("tests/new-adapters.test.ts"),
  "run.effort.none-native": W2_RUN_LIMITATIONS.agyNoneEffort,
  "run.hermetic": supported("tests/agy-isolation.test.ts"),
  "run.hermetic.any-cwd": supported("tests/hermetic-shadow.test.ts", "Requires the sandbox: inside scode the project files the harness would load between the working directory and the project root are hidden from the run (src/hermetic-shadow.ts), so the model's own tools cannot read them either, and a file created during the run is not covered. Without the sandbox the clean-directory rule and its refusal remain. Live on 2026-12-09, Linux, scode 0.7.0, Antigravity 1.5.25 on its own login: with a code word planted in the project, a plain run answered it and a hermetic run from the same directory, without --cwd, did not (exit 0 both)."),
  "run.tools-none": supported("tests/agy-isolation.test.ts"),
  "run.tools-none.writable-autonomy": supported("tests/agy-autonomy.test.ts"),
  "run.tools-none.plain": supported("tests/agy-isolation.test.ts"),
  "run.result-json": supported("tests/new-adapters.test.ts"),
  "run.events-out": eventsOutCell("agy"),
  "run.served-model-evidence": DEFAULT_ROUTE_CELLS.agyServed,
  "run.max-budget-usd": W2_RUN_LIMITATIONS.agyBudget,
  "run.provider-override": W2_RUN_LIMITATIONS.agyProvider,
  "run.provider-override.max-output-tokens": W2_RUN_LIMITATIONS.agyOutputCap,
  "run.provider-override.max-context-tokens": W2_RUN_LIMITATIONS.agyContextCap,
  "run.no-web": W2_RUN_LIMITATIONS.agyNoWeb,
  "run.experiment-project-settings": supported("tests/cwd-project-settings.test.ts", "Live on 2026-12-09, Linux, scode 0.7.0, Antigravity 1.5.25, on its own login: a run with --hermetic --experiment-project-settings answered with the code word of the working directory's AGENTS.md (exit 0). The operator half was not planted on the shared probe host; the private home that keeps the operator's ~/.gemini out is the hermetic one. Requires --hermetic and scode; every directory above the working directory must be free of GEMINI.md, AGENTS.md, and .agents."),
  "run.experiment-mcp": supported("tests/agy-experiment-run.test.ts", "Requires accept_harness_schema agy-tool-summary and accept_harness_prefix agy-error-header; runs as a planted agent without built-in tools."),
  "run.playwright-mcp": supported("tests/agy-playwright-mcp.test.ts", playwrightNote("The run's private home carries mcp_config.json with the trust-checked Playwright server beside the operator's own servers, and a private settings.json that allows the server's tools and, at read-only and low, denies its code-execution tools (browser_run_code*); the operator's files are not written.")),
  "run.prompt-stdin": supported("tests/agy-stdin-prompt.test.ts", "Print mode reads one NDJSON user event per stdin line (official headless docs; the adapter frames the prompt and closes stdin)."),
  "run.usage": supported("tests/result-envelope-agy.test.ts"),
  "run.cost": W2_RUN_LIMITATIONS.agyCost,
  "check.experiment-mcp": supported("tests/agy-experiment-run.test.ts", "Requires accept_harness_schema agy-tool-summary and accept_harness_prefix agy-error-header; runs as a planted agent without built-in tools."),
  "check.hermetic": hermeticCheckDeclaration("agy", "tests/check-hermetic-channels.test.ts"),
};
