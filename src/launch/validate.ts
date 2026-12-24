/**
 * Request validation ahead of a launch, with the launch's own provider
 * meter decision in force.
 *
 * Some of what an adapter validates depends on whether the launch will
 * run behind codemux's provider meter. Project settings that run commands
 * (`--experiment-project-settings`, src/project-command-keys.ts) are
 * accepted only when the meter holds the provider key, and a metered
 * adapter validates its token caps and spend limit differently.
 *
 * One function decides that: `openLaunchMeter`
 * (src/provider-meter/launch.ts). `launchRunRequest` calls it before it
 * validates. A caller that validates before it launches (the `run`
 * command, which checks the request before it reads stdin) calls
 * `validateBeforeLaunch`, which makes the same call in its print-only
 * form: the meter's route opens, nothing listens, and the route closes
 * when validation ends. Both paths therefore accept and refuse the same
 * requests. Before this, the command validated with no route open and
 * refused a provider-override launch that `launchRunRequest` accepts.
 */
import type { BaseAdapter } from "../adapters/base.js";
import type { LaunchOptions } from "../launch.js";
import { openLaunchMeter } from "../provider-meter/launch.js";
import type { RunRequest } from "../types.js";

/** What of a launch decides its meter: the sandbox and its policy. */
export type LaunchMeterShape = Pick<LaunchOptions, "sandbox" | "sandboxPolicyOverrides" | "requestedAutonomy" | "printSandbox">;

/** Validates `request` as `launchRunRequest` will, without starting anything. */
export async function validateBeforeLaunch(adapter: BaseAdapter, request: RunRequest, launch: LaunchMeterShape): Promise<void> {
  // Print-only: the decision and the route, no listener.
  const meter = openLaunchMeter(adapter, request, { ...launch, printSandbox: true });
  try { adapter.validateRunRequest(request, { printOnly: launch.printSandbox === true }); }
  finally { await meter?.close(); }
}
