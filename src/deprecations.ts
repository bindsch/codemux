import type { AgentId } from "./types.js";

export interface Deprecation {
  reason: string;
  /** The agent to use instead, and its product name. */
  replacement: AgentId;
  replacementName: string;
  /** The release that removes the agent. */
  removal: string;
}

/** Agents that still work and will be removed. Every launch, `list`, and
 * `doctor` read this table; an entry is all a new deprecation needs. */
export const DEPRECATIONS: Readonly<Partial<Record<AgentId, Deprecation>>> = {
  // https://github.com/google-gemini/gemini-cli README, read 2026-12-28.
  gemini: {
    reason: "since 2026-06-18 the Gemini CLI serves only Gemini Code Assist Standard/Enterprise licenses and " +
      "paid API or Vertex keys, and it is not tuned for Gemini 4",
    replacement: "agy",
    replacementName: "Antigravity CLI",
    removal: "the next major release",
  },
};

export function deprecationText(agent: AgentId): string | null {
  const entry = DEPRECATIONS[agent];
  if (entry === undefined) return null;
  return `${agent} is deprecated and will be removed in ${entry.removal}; ` +
    `use ${entry.replacement} (${entry.replacementName}) instead. Reason: ${entry.reason}.`;
}

/** One stderr line per launch, never stdout, which can be machine-readable. */
export function warnDeprecated(agent: AgentId): void {
  const text = deprecationText(agent);
  if (text !== null) console.error(`Warning: ${text}`);
}
