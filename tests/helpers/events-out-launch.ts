/** One launch through launchRunRequest with `--events-out`, against a local
 * fixture process that prints a file's bytes as the harness's stdout. Only
 * the adapter's launch configuration is replaced (as in
 * tests/result-empty.test.ts): the runner, the tee, the adapter's result
 * reader and the launch's last envelope step are the real ones. */
import { spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../../src/adapters/index.js";
import type { CopilotAdapter } from "../../src/adapters/copilot.js";
import { launchRunRequest } from "../../src/launch.js";
import type { AgentId, RunRequest, RunResult } from "../../src/types.js";
import { READS_PROMPT } from "./cli.js";

export interface EventsLaunch {
  /** The launch's result, or null when it threw. */
  result: RunResult | null;
  thrown: unknown;
  /** The normalized file; the native file is beside it. */
  path: string;
  /** Removes the launch's directory. */
  cleanup(): void;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function launchWithEvents(agent: AgentId, stdoutFile: string,
  options: { resultJson?: boolean; childExit?: number; failResultReader?: boolean; body?: string; events?: boolean } = {}): Promise<EventsLaunch> {
  const scratch = join(import.meta.dir, "../../scratch/fix");
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "events-out-launch-"));
  const cwd = join(home, "work");
  const out = join(home, "out");
  mkdirSync(cwd);
  mkdirSync(out);
  const ledger = join(home, "calls.jsonl");
  const executable = join(home, "synthetic-harness");
  // A harness whose stdin repeats never sees EOF: one byte is read there (tests/result-empty.test.ts).
  const reads = getAdapter(agent, { PATH: "" }).stdinRepeats({ agent, prompt: "" }) ? "dd bs=1 count=1 >/dev/null 2>&1\n" : READS_PROMPT;
  writeFileSync(executable, `#!/bin/sh\n${reads}${options.body ?? `cat ${quote(stdoutFile)}`}\nexit ${options.childExit ?? 0}\n`, { mode: 0o700 });
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const adapter = getAdapter(agent, env);
  const spies: { mockRestore(): void }[] = [
    spyOn(adapter, "validateRunRequest").mockImplementation(() => {}),
    spyOn(adapter, "beforeLaunch").mockImplementation(() => {}),
    spyOn(adapter, "prepareRun").mockReturnValue({}),
    spyOn(adapter, "prepareSandbox").mockImplementation(() => {}),
    spyOn(adapter, "getEnv").mockReturnValue({}),
    spyOn(adapter, "getRunEnv").mockReturnValue({}),
    spyOn(adapter, "buildExecutionEnv").mockReturnValue(env),
    spyOn(adapter, "buildRunCommand").mockReturnValue([executable]),
    spyOn(adapter, "cleanupRun").mockImplementation(async () => {}),
  ];
  if (agent === "copilot") spies.push(spyOn(adapter as CopilotAdapter, "prepareCopilotModelRun").mockImplementation(() => {}));
  if (options.failResultReader === true) {
    spies.push(spyOn(adapter, "processRunResult").mockImplementation(() => { throw new Error("synthetic result reader failure"); }));
  }
  const previous = { log: process.env.CODEMUX_CALL_LOG, test: process.env.CODEMUX_TEST_LEDGER };
  const path = join(out, "events.jsonl");
  let result: RunResult | null = null;
  let thrown: unknown = null;
  try {
    process.env.CODEMUX_CALL_LOG = ledger;
    process.env.CODEMUX_TEST_LEDGER = ledger;
    const request: RunRequest = { agent, prompt: "synthetic events-out check", cwd, autonomy: "high",
      resultJson: options.resultJson === true, sandboxed: false, ...(options.events === false ? {} : { eventsOut: path }) };
    try { result = await launchRunRequest(adapter, request, { sandbox: false, requestedAutonomy: "high", cwd }); }
    catch (error) { thrown = error; }
  } finally {
    for (const spy of spies.reverse()) spy.mockRestore();
    if (previous.log === undefined) delete process.env.CODEMUX_CALL_LOG; else process.env.CODEMUX_CALL_LOG = previous.log;
    if (previous.test === undefined) delete process.env.CODEMUX_TEST_LEDGER; else process.env.CODEMUX_TEST_LEDGER = previous.test;
  }
  return { result, thrown, path, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
