/**
 * The machine health check behind `codemux doctor` (audit report D,
 * section 3): does this setup work, per harness, without spending. Stages
 * 1-2 (codemux, config, model aliases, scode, usagemux, Keychain) and 3
 * (one row per installed harness) live in their own modules and are free;
 * stage 4 (`--spend`) makes at most one real `codemux check` request per
 * eligible harness, labeled so `codemux calls --sum` reports the cost.
 * The live gate stays the release instrument; this answers "does this
 * setup work" and never certifies a release.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAllAdapters } from "./adapters/index.js";
import { loginHome, VERSION_VERDICT_PROBE_TIMEOUT_MS } from "./harness-health.js";
import { staleClaudePlaintextLogin, stalePlaintextLoginRow } from "./claude-plaintext-login.js";
import {
  aliasRow,
  codexbarRow,
  keychainRowFrom,
  quotaDetail,
  readKeychainStatus,
  readScodeFacts,
  scodeEnvironmentRow,
  usagemuxRowFrom,
} from "./doctor-environment.js";
import { checkHarness } from "./doctor-harness-row.js";
import { applySpendStage } from "./doctor-spend.js";
import {
  validateAgentFilter,
  type MachineCheckFlags,
  type MachineCheckReport,
} from "./doctor-model.js";
import { resolveQuotaGate } from "./quota-gate.js";
import { internalBoundMs } from "./throttle.js";
import { readUsagemuxVersion } from "./usage.js";
import type { CodemuxConfig } from "./types.js";
import { UsageRefusalError } from "./validation.js";

const readPackageFacts = (): { version: string; packageManager: string | null } => {
  const raw = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")
  ) as { version?: unknown; packageManager?: unknown };
  return {
    version: typeof raw.version === "string" ? raw.version : "unknown",
    packageManager: typeof raw.packageManager === "string" ? raw.packageManager : null,
  };
};

/**
 * The per-probe bound in whole milliseconds a `--timeout` in seconds must
 * land on (review round 104): every probe validates its timeout through
 * `validateTimeout` (an integer from 1 ms up), so a flag the CLI accepted
 * but the probes reject — `0.0001` s becomes 0.1 ms — read every installed
 * harness back as `unreadable` instead of refusing the option. The value
 * here is validated at the boundary: seconds from 0.001 to 60 with at
 * most three decimals, exactly the integers 1 to 60000 in milliseconds.
 */
export function doctorTimeoutMs(timeoutSeconds: number): number {
  // A three-decimal value does not always scale to an exact integer in
  // binary floating point (1.001 * 1000 is 1000.9999999999999), so the
  // test runs the other way: the nearest whole millisecond, divided back,
  // must be the very number given. Division rounds correctly, so that
  // holds for exactly the numbers a three-decimal flag parses to and for
  // no finer one (1.0000000001 is not 1000 / 1000).
  const ms = Math.round(timeoutSeconds * 1_000);
  if (!Number.isFinite(timeoutSeconds) || ms / 1_000 !== timeoutSeconds || ms < 1 || ms > 60_000) {
    throw new UsageRefusalError(
      "--timeout must be a number of seconds from 0.001 to 60 with at most three decimals " +
        "(whole milliseconds from 1 to 60000)"
    );
  }
  return ms;
}

export async function runMachineCheck(
  config: CodemuxConfig,
  configError: Error | undefined,
  flags: MachineCheckFlags = {}
): Promise<MachineCheckReport> {
  if (flags.spendCap !== undefined && (!Number.isInteger(flags.spendCap) || flags.spendCap < 0)) {
    throw new UsageRefusalError("--spend-cap must be a whole number of harnesses, 0 or more");
  }
  const pkg = readPackageFacts();
  const selected = validateAgentFilter(flags.only, flags.skip);
  // `--timeout` is the caller's and is used as given. The default is an
  // internal bound: a throttled codemux scales it (src/throttle.ts).
  const timeoutMs =
    flags.timeoutSeconds !== undefined
      ? doctorTimeoutMs(flags.timeoutSeconds)
      : internalBoundMs(VERSION_VERDICT_PROBE_TIMEOUT_MS);

  const environment: Record<string, MachineCheckReport["environment"][string]> = {};
  environment.config =
    configError !== undefined
      ? {
          state: "invalid",
          severity: "broken",
          detail: `${configError.message.split("\n")[0] ?? ""}; ${quotaDetail(config)}`,
          remedy: "fix ~/.config/codemux/config.yaml; codemux doctor prints the parser's message",
        }
      : { state: "ok", severity: "ok", detail: `loads; ${quotaDetail(config)}`, remedy: null };

  const bunPin = pkg.packageManager;
  environment.codemux =
    bunPin !== null && bunPin !== `bun@${Bun.version}`
      ? {
          state: "ok",
          severity: "warn",
          detail: `codemux ${pkg.version} runs under bun ${Bun.version}; the pin is ${bunPin}`,
          remedy: `run through the pinned bun (${bunPin}); the installed keg was built for it`,
        }
      : { state: "ok", severity: "ok", detail: `codemux ${pkg.version} (bun ${Bun.version})`, remedy: null };

  environment.aliases = aliasRow(config);

  const scode = await readScodeFacts();
  const [scodeRow, usagemuxVersion, keychain] = await Promise.all([
    scodeEnvironmentRow(scode),
    readUsagemuxVersion(),
    readKeychainStatus(),
  ]);
  environment.scode = scodeRow;
  const usagemux = usagemuxRowFrom(usagemuxVersion);
  environment.usagemux = usagemux;
  environment.keychain = keychainRowFrom(keychain);
  // Present only when the file is stale, so a healthy report is unchanged.
  const stalePlaintext = staleClaudePlaintextLogin(loginHome(process.env), process.env);
  if (stalePlaintext !== null) environment.claudePlaintextLogin = stalePlaintextLoginRow(stalePlaintext);

  const usagePolicy = resolveQuotaGate({ config: config.quota });
  const adapters = getAllAdapters().filter((adapter) => selected.includes(adapter.id));
  const rows = await Promise.all(
    adapters.map((adapter) =>
      checkHarness(adapter, {
        versionTimeoutMs: timeoutMs,
        scode,
        usagePolicy,
        usagemuxPresent: usagemux.state !== "USAGEMUX-MISSING",
        config,
      })
    )
  );

  environment.codexbar = codexbarRow(rows, usagemux.state !== "USAGEMUX-MISSING");

  // An invalid configuration never spends: the paid stage would run under
  // the defaults the operator did not write (review round 48). The exit
  // code below is 2 for the configuration error in any case.
  if (configError === undefined) {
    await applySpendStage(rows, flags);
  } else if (flags.spend) {
    environment.config = {
      ...environment.config!,
      detail: `${environment.config!.detail}; the paid stage did not run (fix the configuration first)`,
    };
  }

  const summary = {
    ok: rows.filter((row) => row.severity === "ok").length,
    warn: rows.filter((row) => row.severity === "warn").length,
    broken: rows.filter((row) => row.severity === "broken").length,
    notInstalled: rows.filter((row) => !row.installed).length,
  };
  const environmentBroken = Object.values(environment).some((row) => row.severity === "broken");
  const environmentWarn = Object.values(environment).some((row) => row.severity === "warn");
  const exitCode =
    configError !== undefined
      ? 2
      : summary.broken > 0 || environmentBroken
        ? 1
        : flags.strict === true && (summary.warn > 0 || environmentWarn)
          ? 1
          : 0;

  return {
    schema: "codemux-doctor-1",
    codemux: { version: pkg.version },
    environment,
    harnesses: rows,
    summary,
    exitCode,
  };
}

// Re-exported so `codemux doctor` and its tests have one import point for
// the check's public surface.
export { probeScodeNamespace } from "./doctor-environment.js";
export {
  usageClientTimeoutSeconds,
  USAGE_CLIENT_TIMEOUT_SECONDS,
  validateAgentFilter,
} from "./doctor-model.js";
export type {
  EnvironmentRow,
  HarnessRow,
  MachineCheckFlags,
  MachineCheckReport,
  MachineCheckState,
  RowSeverity,
} from "./doctor-model.js";
export { MACHINE_CHECK_LABEL_KEY, runSpendProbe, spendProbeArgv } from "./doctor-spend.js";
