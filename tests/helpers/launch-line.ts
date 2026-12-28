import { expect } from "bun:test";
import { deprecationText } from "../../src/deprecations.js";
import type { AgentId } from "../../src/types.js";

/** A clean session's stderr: the launch line with the model and its source,
 * after the lines every launch of that agent prints, and nothing else. */
export function expectOnlySessionLaunchLine(stderr: string, agent?: AgentId): void {
  const lines = stderr.trimEnd().split("\n");
  const launch = lines.pop()!;
  const named = launch.match(/^Starting a session with ([a-z]+) \(model: [^()]+, [^()]+\)(?: \(sandboxed\))?\.\.\.$/)?.[1];
  expect(named, stderr).toBeDefined();
  if (agent !== undefined) expect(named).toBe(agent);
  const deprecated = deprecationText(named as AgentId);
  if (deprecated !== null) expect(lines.shift()).toBe(`Warning: ${deprecated}`);
  if (launch.includes("(model: harness default, no codemux default)")) {
    expect(lines.shift()).toStartWith(`Note: codemux ships no default model for ${named}, `);
  }
  expect(lines).toEqual([]);
}
