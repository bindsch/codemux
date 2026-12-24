import { supported } from "./features.js";

export const CODEX_SESSION_TOOLS = supported("tests/session-codex-catalog.test.ts",
  "Native tool config is reapplied on fresh/resumed threads. Writable autonomy requires verified Codex >=0.166.0, a local model descriptor, and a sandbox-readable lifetime-scoped model_catalog_json file.");
export const CODEX_SESSION_PROJECT = supported("tests/session-codex-parity.test.ts",
  "The private native config grants project trust, startup retains repository documents/hooks, and the driver records project-settings mode on fresh/resumed threads.");
export const CODEX_SESSION_PLAYWRIGHT = supported("tests/session-codex-playwright-pin.test.ts",
  "Requires sandbox and low autonomy; the trust-checked server rides the app-server -c overrides, the spawn re-stats its binary, and the record carries the flag for the resume probe.");

/** Each note names the live session that proved it (2026-12-11). */
export const AIDER_SESSION_SUPPORTED = {
  project: supported("tests/aider-project-settings.test.ts",
    "Every turn starts aider through codemux's isolated entry point with the flags of the allowlisted `.aider.conf.yml` keys, read again before each turn (src/aider-project-settings.ts). Requires --hermetic and scode. " +
    "Live on 2026-12-11, Aider 0.86.2 on Linux with scode 0.7.0, through the provider override on a stand-in OpenAI-compatible endpoint: `codemux session -a aider --cwd <dir> --hermetic --experiment-project-settings --sandbox --auto low` with `read: CONVENTIONS.md`, `model: planted-model` and `openai-api-base: http://127.0.0.1:1/v1` exited 0 with `\"type\":\"assistant_message\",...,\"text\":\"MARKER-SEEN\"`; the same session without the flag answered `MARKER-ABSENT`."),
  playwrightMcp: supported("tests/aider-playwright.test.ts",
    "One tool loop and one sandboxed playwright-mcp server serve all turns of the session, so the browser keeps its pages between turns; both stop when the session ends. Requires a provider override, scode and --auto low. " +
    "Live on 2026-12-11, Aider 0.86.2 on Linux with scode 0.7.0, through the provider override on a stand-in OpenAI-compatible endpoint that asks for `browser_navigate` on https://example.com: `codemux session -a aider --cwd <dir> --sandbox --auto low --enable-playwright-mcp` exited 0 with an assistant_message that holds `Page Title: Example Domain`."),
} as const;
