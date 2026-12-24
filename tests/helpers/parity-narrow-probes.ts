/** Executable probes for the narrow parity cells (src/parity/narrow-*.ts).
 * Every probe uses the plain setup for every harness: no provider
 * override unless the probe says so, not hermetic, default options. A
 * probe never starts a process; it stops at the validation boundary. */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { BaseAdapter, getAdapter } from "../../src/adapters/index.js";
import * as adapters from "../../src/adapters/index.js";
import { QwenAdapter } from "../../src/adapters/qwen.js";
import { getDefaultConfig } from "../../src/config.js";
import { registerTuiCommand } from "../../src/tui-command.js";
import { providerOverrideEnvNames } from "../../src/provider-override.js";
import { resolveSessionRequest, type SessionCommandOptions } from "../../src/session/cli-request.js";
import { UsageRefusalError } from "../../src/validation.js";
import type { AgentId, RunRequest } from "../../src/types.js";
import { aiderInstallEnvironment } from "./aider-install.js";
import { refusingCall } from "./session-cli-hermetic.js";

/** `message` null: the request passed validation. */
export interface ProbeOutcome { message: string | null; code: number | null }
const passed = new Error("synthetic validation boundary");

export function capture(call: () => unknown): ProbeOutcome {
  try { call(); return { message: null, code: null }; }
  catch (error) {
    if (error === passed) return { message: null, code: null };
    if (!(error instanceof UsageRefusalError)) throw error;
    return { message: error.message, code: 64 };
  }
}

/** The synthetic repository boundary the capability tests share: an empty
 * working directory that reads as a repository, no binary on PATH, and
 * no process. Returns the restore calls. */
export function installBoundary(cwd: string): Array<() => void> {
  const exists = fs.existsSync;
  const stat = fs.statSync;
  const gitPath = join(cwd, ".git");
  const existsMock = spyOn(fs, "existsSync").mockImplementation((path) => String(path) === gitPath || exists(path));
  const statMock = spyOn(fs, "statSync").mockImplementation(((path, options) => stat(String(path) === gitPath ? cwd : path, options)) as typeof fs.statSync);
  const which = spyOn(Bun, "which").mockReturnValue(null);
  const construct = adapters.getAdapter;
  const adapterEnv = spyOn(adapters, "getAdapter").mockImplementation((agent, env) => construct(agent, env ?? (agent === "aider" ? aiderInstallEnvironment() : {})));
  const restores = [() => existsMock.mockRestore(), () => statMock.mockRestore(), () => which.mockRestore(), () => adapterEnv.mockRestore()];
  for (const name of ["spawn", "spawnSync"] as const) {
    const mock = spyOn(Bun, name).mockImplementation(() => { throw new Error(`unexpected Bun.${name} in parity validation`); });
    restores.push(() => mock.mockRestore());
  }
  return restores;
}

export function overrideEnvironment(agent: AgentId): Record<string, string> {
  const names = providerOverrideEnvNames(agent);
  return { [names.baseUrl]: "https://parity.invalid/v1", [names.apiKey]: "synthetic-key", [names.model]: "parity-model" };
}

/** One run request through the adapter's own validator, on the harness's own login unless `override`. */
export function runProbe(agent: AgentId, cwd: string, input: Partial<RunRequest>, override = false): ProbeOutcome {
  const environment = { ...(agent === "aider" ? aiderInstallEnvironment() : {}), ...(override ? overrideEnvironment(agent) : {}) };
  const adapter = getAdapter(agent, environment);
  return capture(() => adapter.validateRunRequest({ agent, prompt: "parity", autonomy: "read-only", sandboxed: true, cwd, ...input }));
}

/** One session request, stopped where the run validator would start. */
export function sessionProbe(agent: AgentId, cwd: string, options: SessionCommandOptions): ProbeOutcome {
  const runBoundary = spyOn(BaseAdapter.prototype, "validateRunRequest").mockImplementation(() => { throw passed; });
  const override = spyOn(BaseAdapter.prototype, "providerOverride").mockReturnValue(null);
  const lstat = fs.lstatSync;
  const ancestors = options.experimentProjectSettings ? spyOn(fs, "lstatSync").mockImplementation(((path, statOptions) => {
    if (!String(path).startsWith(cwd)) {
      if ((statOptions as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error("synthetic absent ancestor configuration"), { code: "ENOENT" });
    }
    return lstat(path, statOptions);
  }) as typeof fs.lstatSync) : undefined;
  try {
    const result = refusingCall(() => resolveSessionRequest({ agent, sandbox: true, auto: "high", cwd, ...options }, getDefaultConfig()));
    return { message: result.message || null, code: result.code };
  } catch (error) {
    if (error === passed) return { message: null, code: null };
    if (error instanceof UsageRefusalError) return { message: error.message, code: 64 };
    throw error;
  } finally { ancestors?.mockRestore(); override.mockRestore(); runBoundary.mockRestore(); }
}

/** One `codemux tui` command line, stopped before the harness is looked up. */
export async function tuiProbe(agent: AgentId, args: string[]): Promise<ProbeOutcome> {
  const program = new Command();
  registerTuiCommand(program, getDefaultConfig(), () => {});
  const messages: string[] = [];
  let code: number | null = null;
  const exit = new Error("synthetic command exit");
  const mocks = [
    spyOn(console, "error").mockImplementation((...values: unknown[]) => { messages.push(values.join(" ")); }),
    spyOn(process, "exit").mockImplementation(((value?: number) => { code = value ?? 0; throw exit; }) as typeof process.exit),
    spyOn(BaseAdapter.prototype, "isAvailable").mockImplementation(() => { throw passed; }),
    spyOn(QwenAdapter.prototype, "isAvailable").mockImplementation(() => { throw passed; }),
    spyOn(Object.getPrototypeOf(getAdapter("cursor", { PATH: "" })) as BaseAdapter, "isAvailable").mockImplementation(() => { throw passed; }),
    spyOn(BaseAdapter.prototype, "providerOverride").mockReturnValue(null),
  ];
  try { await program.parseAsync(["node", "codemux", "tui", "-a", agent, "--sandbox", ...args]); }
  catch (error) { if (error !== exit && error !== passed) throw error; }
  finally { for (const mock of mocks.reverse()) mock.mockRestore(); }
  const message = messages.join("\n");
  return message === "" || message.includes(passed.message) ? { message: null, code: null } : { message, code };
}
