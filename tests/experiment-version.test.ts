import { afterEach, expect, test } from "bun:test";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { HARNESS_CONTRACTS } from "../src/harness-contracts.js";
import { prepareExperimentRuns } from "../src/launch/experiment-arms.js";
import { readUncontractedHarnessVersion } from "../src/launch/experiment-version.js";
import { GEMINI_EXPERIMENT_VERSION } from "../src/gemini-experiment-run.js";
import type { RunContext } from "../src/run-context.js";
import type { RunRequest } from "../src/types.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";

// Live on 2026-12-12, Linux, Gemini CLI 0.60.0: every `--experiment-mcp`
// run failed with "pinned to installed version 0.60.0". Gemini has no entry
// in HARNESS_CONTRACTS, so the launch gate returned null for its version
// and the experiment's release pin compared null with "0.60.0".
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fake(binaries: Record<string, string>): Record<string, string> {
  const created = createFakeBinaryEnv({ scode: "exit 0", ...binaries });
  cleanups.push(created.cleanup);
  return created.env;
}
const versionScript = (text: string) => `if [ "$1" = "--version" ]; then printf '%s\\n' '${text}'; exit 0; fi\nexit 7`;

test("Gemini has no run contract, which is why the experiment reads its version itself", () => {
  expect(HARNESS_CONTRACTS.gemini).toBeUndefined();
});

test("reads the installed version of a harness without a run contract", async () => {
  const env = fake({ gemini: versionScript("0.60.0") });
  expect(await readUncontractedHarnessVersion("gemini", "gemini", undefined, env)).toBe("0.60.0");
});

test("answers null for a missing binary, an unreadable version, and a harness the launch gate reads", async () => {
  expect(await readUncontractedHarnessVersion("gemini", "gemini", undefined, fake({}))).toBeNull();
  expect(await readUncontractedHarnessVersion("gemini", "gemini", undefined, fake({ gemini: versionScript("no version here") }))).toBeNull();
  expect(await readUncontractedHarnessVersion("codex", "codex", undefined, fake({ codex: versionScript("0.60.0") }))).toBeNull();
});

test("the experiment prepare chain hands Gemini's release pin the installed version", async () => {
  for (const installed of [GEMINI_EXPERIMENT_VERSION, "0.61.0"]) {
    const env = fake({ gemini: versionScript(installed) });
    const seen: (string | null | undefined)[] = [];
    const context = { experimentGemini: { prepare: async (version?: string | null) => { seen.push(version); } } } as unknown as RunContext;
    const request = { agent: "gemini", prompt: "p", autonomy: "read-only", experimentMcp: "spec.json", passthroughEnv: [] } as unknown as RunRequest;
    await prepareExperimentRuns(new GeminiAdapter(), request, { sandbox: true } as never, context, env);
    expect(seen).toEqual([installed]);
    expect(context.harnessVersion).toBe(installed);
  }
});
