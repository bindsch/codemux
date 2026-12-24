import { supported } from "./features.js";

/** Cells carried by evidence codemux reads on the harness's own login:
 * agy's conversation record, and the default-route provider meter of
 * Codex and OpenCode. Each note names the live run behind it. */
export const DEFAULT_ROUTE_CELLS = {
  agyServed: supported("tests/agy-served-model.test.ts",
      "agy's stream and envelope name no model; codemux reads the provider's response model from agy's own conversation record (gen_metadata, response_model) after the run, and warns when it is not the model asked for. Live on 2026-12-09, Linux, Antigravity 1.5.25, own login: -m gemini-4-carbon reported served_model gemini-4-carbon, the display name Gemini 4 Hydrogen (Low) reported gemini-4-hydrogen, and a run without -m reported gemini-4-neon."),
  codexServed: supported("tests/default-route-meter.test.ts",
      "On run and check codemux puts its provider meter in front of Codex's own endpoint (a model_providers entry that keeps the login, src/codex-default-route.ts) and reads the model each response names. Sessions have no meter, and a TUI launch reports no served model. Live on 2026-12-09, Linux, own login, through codemux: Codex 0.169.0 on a ChatGPT login reported served_model gpt-6.2-sol without -m and gpt-6-luna with -m gpt-6-luna."),
  codexBudget: supported("tests/default-route-meter.test.ts",
      "Kept by the same default-route meter on run and check: each response is charged at the operator's stated price (CODEMUX_CODEX_PROVIDER_*_USD_PER_MTOK) or codemux's price table, and no request is sent past the limit. A model without a price stops the run with budget-unpriced. Sessions refuse the flag; a TUI launch keeps it through the same meter (tui.max-budget-usd). Live on 2026-12-09, Linux, own login, through codemux: Codex 0.169.0, limit 0.01 with a stated price: one request, failure_code budget-limit, exit 1; limit 5: exit 0 with the spend reported."),
  opencodeServed: supported("tests/default-route-meter.test.ts",
      "On run and check codemux puts its provider meter in front of the provider's own endpoint, which OpenCode's model catalog names (provider.<id>.options.baseURL in a config layer keeps the login, src/opencode-default-route.ts), and reads the model each response names. The provider is the one the model names, or the only one in OpenCode's login store; with several logins and no model the run has no meter and served_model stays null. Live on 2026-12-09, Linux, own login, through codemux: OpenCode 1.19.5 on an API-key login reported served_model glm-5.3 with and without -m."),
  opencodeBudget: supported("tests/default-route-meter.test.ts",
      "Kept by the same default-route meter on run and check, at the operator's stated price (CODEMUX_OPENCODE_PROVIDER_*_USD_PER_MTOK), the endpoint's reported cost, or codemux's price table. A run whose provider is not known (several logins and no model) and every session refuse the flag. Live on 2026-12-09, Linux, own login, through codemux: OpenCode 1.19.5, limit 0.01 with a stated price: one request, failure_code budget-limit, exit 1; limit 5: the file's content, exit 0, two requests charged."),
};
