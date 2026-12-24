import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeOwnedSync } from "./fs-durable.js";
import type { AutonomyLevel, ToolSelection } from "./types.js";

/** Gemini 0.60.0 accepts --policy paths at the user tier. A priority of
 * 999 outranks built-in and workspace rules in every approval mode.
 * Evidence: gemini-LUNNHKPJ.js option("policy"); chunk-M6NSK26M.js
 * PolicyRuleSchema/getPolicyTier (2026-11-09). */
export const GEMINI_POLICY_PRIORITY = 999;
export const GEMINI_POLICY_FILENAME = "codemux-policy.toml";
export const GEMINI_WEB_TOOLS = ["google_web_search", "web_fetch"] as const;

export interface GeminiPolicyOptions { tools?: ToolSelection; web?: boolean; autonomy?: AutonomyLevel; experimentMcp?: string }

/** The deny rules of `--tools none` and `--no-web`. A launch with these needs a private home. */
export function geminiToolPolicy(options: GeminiPolicyOptions): string | null {
  const names = options.tools === "none" ? ["*"] : options.web === false ? [...GEMINI_WEB_TOOLS] : [];
  if (names.length === 0) return null;
  return names.map((name) =>
    `[[rule]]\ntoolName = ${JSON.stringify(name)}\ndecision = "deny"\npriority = ${GEMINI_POLICY_PRIORITY}\n`
  ).join("\n");
}

/** Web fetch at read-only. Gemini's plan mode (bundle/policies/plan.toml,
 * 0.60.0, read 2026-12-24) asks the user before `web_fetch` in an
 * interactive session only; a headless run falls through to the rule that
 * denies every tool not listed, and the tool is left out of the request.
 * `google_web_search` is allowed there already (read-only.toml). The
 * default mode of `--auto low` leaves `web_fetch` out of a headless
 * request in the same way (8 tools offered, live 2026-12-24). This rule
 * allows `web_fetch` in those two modes alone; writes and shell stay
 * denied by each mode's own rules. The text is the same at both levels. */
export function geminiWebGrant(options: GeminiPolicyOptions): string | null {
  // An experiment run offers the experiment's tools only and writes its own policy file.
  if ((options.autonomy !== "read-only" && options.autonomy !== "low") || options.tools === "none" || options.web === false || options.experimentMcp) return null;
  return `[[rule]]\ntoolName = "web_fetch"\ndecision = "allow"\npriority = ${GEMINI_POLICY_PRIORITY}\nmodes = ["plan", "default"]\n`;
}

/** Every rule codemux adds for this launch, or null when it adds none. */
export function geminiPolicyText(options: GeminiPolicyOptions): string | null {
  return geminiToolPolicy(options) ?? geminiWebGrant(options);
}

export function writeGeminiToolPolicy(home: string, options: GeminiPolicyOptions): string | null {
  const policy = geminiPolicyText(options);
  if (policy === null) return null;
  const path = join(home, GEMINI_POLICY_FILENAME);
  writeOwnedSync(path, policy, 0o600);
  return path;
}

/** The grant of a launch without a private home: a file codemux ships,
 * with the text of geminiWebGrant (tests/gemini-policy.test.ts compares
 * them). Nothing is written under the operator's Gemini directory. */
export const GEMINI_WEB_GRANT_PATH = fileURLToPath(new URL("../resources/gemini-web-grant.toml", import.meta.url));
