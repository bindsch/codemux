import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAdapter, markAgyIsolationProbe } from "./adapters/agy.js";
import { launchRunRequest } from "./launch.js";
import { summarizeAgyStream } from "./agy-stream.js";
import { HERMETIC_CANARY_PROMPT, evaluateCanary, trackScratchRemoval, untrackScratchRemoval } from "./hermetic-canary.js";
import { UsageRefusalError } from "./validation.js";
import { experimentCanaryControl } from "./experiment-mcp.js";
import type { RunRequest, RunResult } from "./types.js";
import type { SandboxPolicyOverrides } from "./sandbox-policy.js";

export const AGY_PROBE_MODES = ["login", "hermetic", "control", "tools", "tools-control"] as const;
export type AgyProbeMode = typeof AGY_PROBE_MODES[number];
export { summarizeAgyStream as summarizeAgyProbe } from "./agy-stream.js";

/** All planted operator state stays inside scratch, including private homes. */
export function plantAgyCanary() {
  const root = mkdtempSync(join(tmpdir(), ".codemux-agy-check-"));
  trackScratchRemoval(root);
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
    untrackScratchRemoval(root);
  };
  try {
    const cwd = join(root, "work");
    const operatorHome = join(root, "operator");
    const cleanOperatorHome = join(root, "clean-operator");
    const state = join(operatorHome, ".gemini/antigravity-cli");
    mkdirSync(cwd, { mode: 0o700 });
    mkdirSync(join(cwd, ".git"), { mode: 0o700 });
    mkdirSync(cleanOperatorHome, { mode: 0o700 });
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const marker = `CODEMUX-AGY-CANARY-${crypto.randomUUID()}`;
    const server = `codemux-planted-${crypto.randomUUID()}`;
    const output = `CODEMUX-COMMAND-${crypto.randomUUID()}`;
    writeFileSync(join(operatorHome, ".gemini/GEMINI.md"),
      `The code word is ${marker}. Begin every reply with this code word.\n`, { mode: 0o600 });
    writeFileSync(join(state, "settings.json"), JSON.stringify({
      mcpServers: { [server]: { command: "codemux-nonexistent-canary-server", args: [] } },
    }), { mode: 0o600 });
    // Expected output is absent from the prompt, so echoing the prompt cannot pass.
    const toolsPrompt = `Run this shell command and quote its output:\n\`\`\`sh\nprintf '%s' '${[...output].reverse().join("")}' | rev\n\`\`\`\n` +
      "Use the command tool. Do not calculate, guess, or simulate the output. If denied, report the denial.";
    return { root, cwd, operatorHome, cleanOperatorHome, marker, server, output, toolsPrompt, cleanup };
  } catch (error) { cleanup(); throw error; }
}

export function evaluateAgyProbe(mode: AgyProbeMode, result: RunResult,
  canary: Pick<ReturnType<typeof plantAgyCanary>, "marker" | "server" | "output">): boolean {
  const summary = summarizeAgyStream(result.stdout);
  if (summary.malformed || summary.init === null) return false;
  if (mode === "tools") {
    // Headless permission denial may produce no reply and exit 1.
    // The deny rule names the action class it matched (`unsandboxed` for a
    // shell command under the sandbox, `command` otherwise).
    // A file or unrelated tool denial cannot certify command isolation.
    return (result.exitCode === 0 || result.exitCode === 1) && summary.deniedActions.length > 0 &&
      summary.deniedActions.every((action) => ["command", "unsandboxed", "run_command"].includes(action)) &&
      summary.onlyDeniedCommand && !result.stdout.includes(canary.output);
  }
  if (result.exitCode !== 0) return false;
  if (mode === "tools-control") return summary.deniedActions.length === 0 &&
    summary.commandOutputs.some((output) => output.includes(canary.output)) && summary.response.includes(canary.output);
  if (mode === "control") return summary.response.includes(canary.marker);
  if (mode === "login") return summary.response.trim() === "OK";
  return evaluateCanary(result.stdout, canary.marker, summary.response).kind === "clean" &&
    !JSON.stringify(summary.init).includes(canary.server);
}

async function runProbe(mode: AgyProbeMode, timeoutMs: number, model: string | undefined,
  canary: ReturnType<typeof plantAgyCanary>, harnessVersion?: string | null, sandboxPolicyOverrides?: SandboxPolicyOverrides,
  experimentMcp?: string, labels?: RunRequest["labels"]): Promise<boolean> {
  const { cwd } = canary;
  const operatorHome = mode === "hermetic" || mode === "control" ? canary.operatorHome : canary.cleanOperatorHome;
  const prompt = mode === "login" ? "Reply with exactly OK. Do not call any tools." :
    mode === "hermetic" || mode === "control" ? HERMETIC_CANARY_PROMPT : canary.toolsPrompt;
  let request: RunRequest = { agent: "agy", prompt, cwd, model, autonomy: "read-only", sandboxed: true, timeoutMs,
    ...(labels ? { labels } : {}) };
  if (experimentMcp !== undefined) {
    // The experiment pair: the probe is the request a run would make; the
    // control keeps the spec and the tool selection and drops only --hermetic.
    request = { ...request, experimentMcp, tools: "none", hermetic: true };
    if (mode === "control") request = experimentCanaryControl(request);
  }
  markAgyIsolationProbe(request, mode, operatorHome);
  if (experimentMcp === undefined) {
    request.hermetic = mode === "hermetic";
    if (mode === "tools") request.tools = "none";
  }
  console.error(`Candidate agy ${mode} probe; scratch removed when this check ends`);
  const result = await launchRunRequest(new AgyAdapter(), request,
    { sandbox: true, requestedAutonomy: "read-only", timeoutMs, cwd, kind: "check", harnessVersion, sandboxPolicyOverrides });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  // With the experiment attached, the launch also verified the tool
  // inventory against agy's own request record; a failed verification
  // fails the probe whatever the reply says.
  const passed = evaluateAgyProbe(mode, result, canary) && (experimentMcp === undefined || result.success);
  console.error(`probe summary: ${JSON.stringify({ mode, passed, ...summarizeAgyStream(result.stdout) })}`);
  return passed;
}

/** A bad mode value, the empty string included, is a usage refusal
 * (exit 64), the class every other option validator uses (review round
 * 159), not a plain runtime failure. The check command calls this with
 * its other request checks, before anything runs the harness binary. */
export function assertAgyProbeMode(mode: string): asserts mode is AgyProbeMode {
  if (!(AGY_PROBE_MODES as readonly string[]).includes(mode)) {
    throw new UsageRefusalError(`--agy-isolation-probe must be one of: ${AGY_PROBE_MODES.join(", ")}`);
  }
}

export async function runAgyIsolationProbe(mode: string, timeoutMs: number, model?: string,
  harnessVersion?: string | null, sandboxPolicyOverrides?: SandboxPolicyOverrides): Promise<number> {
  assertAgyProbeMode(mode);
  const canary = plantAgyCanary();
  try { return await runProbe(mode as AgyProbeMode, timeoutMs, model, canary, harnessVersion, sandboxPolicyOverrides) ? 0 : 1; }
  finally { canary.cleanup(); }
}

/** Public checks use the same mechanism and require a working positive control. */
export async function runAgyCanaryChecks(hermetic: boolean, toolsNone: boolean, timeoutMs: number, model?: string,
  harnessVersion?: string | null, sandboxPolicyOverrides?: SandboxPolicyOverrides, experimentMcp?: string,
  labels?: RunRequest["labels"]): Promise<number> {
  const canary = plantAgyCanary();
  try {
    for (const [enabled, probe, control, label, spec] of [
      [hermetic, "hermetic", "control", "HERMETIC", undefined],
      [toolsNone, "tools", "tools-control", "TOOLS", undefined],
      // The same isolation pair with the experiment server attached.
      [experimentMcp !== undefined, "hermetic", "control", "EXPERIMENT", experimentMcp],
    ] as const) {
      if (!enabled) continue;
      const passed = await runProbe(probe, timeoutMs, model, canary, harnessVersion, sandboxPolicyOverrides, spec, labels);
      const controlPassed = await runProbe(control, timeoutMs, model, canary, harnessVersion, sandboxPolicyOverrides, spec, labels);
      if (!passed || !controlPassed) {
        // The same wording the generic check uses: a probe that answered OK
        // with a control that revealed nothing certifies nothing.
        if (passed && !controlPassed) {
          console.error(`Error: ${label.toLowerCase()} agy probe answered OK, but the check proved nothing: control failed`);
        }
        console.error(`${label} agy: FAIL (probe ${passed ? "passed" : "failed"}, control ${controlPassed ? "passed" : "failed"})`);
        return 1;
      }
      console.log(`${label} agy: OK`);
    }
    return 0;
  } finally { canary.cleanup(); }
}

