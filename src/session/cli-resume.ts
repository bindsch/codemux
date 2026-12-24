// The resume half of `codemux session` startup: registry path, harness
// home, provider identity, the resume lookup, and the containment
// guards (design §4.8). src/session/cli.ts owns the command; this runs
// after session/cli-request.ts has validated the flags.
import { randomUUID } from "node:crypto";
import { effectiveLoginStoreGrant } from "../sandbox-login-policy.js";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectSettingsConfigRoot, projectSettingsSessionDirPath } from "../claude-project-config.js";
import {
  codexProviderSessionsParent,
  codexSessionProviderHomePath,
} from "../codex-provider.js";
import { kimiPrivateBrandHome } from "../kimi-hermetic.js";
import {
  providerIdentityBaseUrl,
  requireProviderOverride,
  type ProviderOverride,
} from "../provider-override.js";
import { sandboxIsStrict, sandboxRestrictsNetwork, type SandboxOptions, type ScodeTrustLevel } from "../sandbox.js";
import type { BaseAdapter } from "../adapters/base.js";
import { openSessionMeter } from "./session-meter.js";
import { qwenSessionStrictHomePath } from "../qwen-strict-home.js";
import type { AgentId, AutonomyLevel, RunRequest } from "../types.js";
import type { SessionAgentSupport } from "./cli-agents.js";
import {
  aiderHarnessHome,
  agyHarnessHome,
  claudeFamilyHarnessHome,
  codexHarnessHome,
  kimiHarnessHome,
  opencodeHarnessHome,
  turnAgentHarnessHome,
  turnAgentHermeticParent,
} from "./cli-homes.js";
import { turnAgentStateRoot } from "./turn-driver-homes.js";
import { isTurnAgent } from "./turn-driver-launch.js";
import { isGeminiStrictSession } from "./gemini-strict-home.js";
import type { SessionCommandOptions } from "./cli-request.js";
import { sessionKeyedHomePath } from "./private-home-key.js";
import { CWD_REBIND, NATIVE_SESSION } from "./rebind-state.js";
import { PROVIDER_NET_SESSION } from "../provider-net-env.js";
import { assertResumeIdShape, exitOnResumeRefusal, exitWithCode, usageError } from "./cli-usage.js";
import {
  lookupForResume,
  registryInside,
  resumedLoginStoreGrant,
  sessionRegistryPath,
  type ResumeLookup,
  type ResumeProbe,
} from "./registry.js";

/** The verdict of the locked resume claim: exit on a refusal, else note a
 * working-directory move. The move is read from the entry the claim judged
 * under the writer lock, never from the earlier unlocked lookup, whose
 * entry another process may have moved since. Only a typed `--rebind-cwd`
 * passes the guard with another directory. */
export function settleResumeClaim(id: string, registryPath: string, claimed: ResumeLookup, cwd: string): void {
  exitOnResumeRefusal(id, registryPath, claimed);
  if (claimed.outcome !== "ok") return;
  const moved = claimed.entry.cwd !== cwd;
  if (moved) Object.assign(CWD_REBIND, { from: claimed.entry.cwd, to: cwd });
  Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null, ...claimed.native });
}

/** The home a resumed Qwen session's transcript lives in, or null when the
 * session keeps none. A sandboxed strict or project-settings session runs
 * from `strict-sessions/<id>` under the Qwen home (the turn launch opens it
 * under the same condition, turn-driver-launch.ts), and that launch would
 * create a missing one empty. The resume checks it first. */
export function qwenResumeSessionHome(input: {
  brandHome: string; sessionId: string; sandboxed: boolean; projectSettings: boolean; strict: boolean;
}): string | null {
  return input.sandboxed && (input.projectSettings || input.strict)
    ? qwenSessionStrictHomePath(input.brandHome, input.sessionId) : null;
}

export function resolveSessionContext({
  options,
  agentId,
  sessionSupport,
  override,
  autonomy,
  passthroughEnv,
  enablePlaywrightMcp,
  hermetic,
  experimentProjectSettings,
  sandboxOptions,
  sandboxLoginStoreTyped,
  sandboxTrust,
  sandboxNoNet,
  sandboxScrubEnv,
  sandboxBlock,
  workdir,
  adapter,
  model,
  maxBudgetUsd,
  runLike,
}: {
  runLike?: RunRequest | undefined;
  /** The session's adapter, model and spend limit: what its provider meter is opened from (session-meter.ts). */
  adapter?: BaseAdapter;
  model?: string | undefined;
  maxBudgetUsd?: number | undefined;
  options: SessionCommandOptions;
  agentId: AgentId;
  sessionSupport: SessionAgentSupport;
  override: ProviderOverride | null;
  autonomy: AutonomyLevel;
  passthroughEnv: string[];
  enablePlaywrightMcp: boolean;
  hermetic: boolean;
  experimentProjectSettings: boolean;
  /** The session's resolved sandbox options: a resume rewrites their
   * login-store grant to the one the record allows. */
  sandboxOptions?: SandboxOptions | undefined;
  /** Whether `--sandbox-login-store` was typed, not a configured default. */
  sandboxLoginStoreTyped?: boolean;
  sandboxTrust: ScodeTrustLevel;
  sandboxNoNet: boolean;
  sandboxScrubEnv: boolean;
  sandboxBlock: readonly string[];
  workdir: string;
}) {
  const registryPath = sessionRegistryPath();
  // CODEX_HOME reaches only a codex session's child, so only codex
  // validates it: codexHarnessHome's refusals (a relative or padded
  // value) must not end a claude/zai/agy/kimi/opencode/aider session
  // over a variable its harness never reads (review D8,
  // correctness 2).
  // Computed at the first codex arm below, at most once.
  let realCodexHome: string | null = null;
  const codexHome = (): string =>
    (realCodexHome ??= codexHarnessHome(passthroughEnv));
  // The validated override a codex session's provider home is built
  // from — requireProviderOverride is the adapters' own gate, the
  // same refusal validateRunRequest already ran above. The home's
  // path is needed before anything spawns because it feeds the
  // resume guards: an override session resumes only under the same
  // endpoint AND session id's home (§4.8).
  const codexOverride =
    agentId === "codex" && override !== null
      ? requireProviderOverride("codex", override, [
          "baseUrl",
          "apiKey",
        ]) as ProviderOverride & { baseUrl: string; apiKey: string }
      : null;
  // Resume: the id must match the agent's session id shape (the
  // registry check follows); extracted here because a codex override
  // resume's harness home is keyed by it.
  let resumeId: string | undefined;
  if (options.resume !== undefined) {
    assertResumeIdShape(sessionSupport, options.resume);
    resumeId = options.resume;
  }
  // A claude-family session's id, minted HERE rather than inside
  // buildClaudeSessionCommand: a hermetic session's private config
  // directory is keyed by it — plain --hermetic and
  // --experiment-project-settings share the one directory — and both
  // the harness home below and the record need that key before
  // anything spawns. A resume reuses the recorded id (the same UUID
  // the directory was keyed by). The aider precedent, one family
  // earlier (aiderSessionId below).
  const claudeSessionId =
    agentId === "claude" || agentId === "zai" ? resumeId ?? randomUUID() : undefined;
  // The harness state home (§4.8). A codex override session's home
  // is keyed per session id (review D1, security: no directory is
  // shared across sessions — a naming rule, not an access
  // boundary; the shared parent stays child-writable, review D5,
  // security, stated in full at codexSessionProviderHomePath). A
  // resume computes its key from the id the registry recorded; a
  // fresh session learns its id only at thread/start, long after
  // the spawn env needs a home, so its start-time harness_home is
  // the `.codemux-provider` parent every final path sits under —
  // a conservative containment cover, while the record itself
  // gets the true keyed path (harnessHomeFor) once the id exists.
  // A HERMETIC codex/kimi/agy session's home is its private home's
  // settled spelling — the session-keyed directory the driver
  // records at its settle (settledPrivateHomePath, settledAgyHarnessHome
  // in the drivers) — on a resume, where the id is known;
  // a fresh session's cover is the parent every keyed path sits
  // under, the override arm's own conservative-cover rule.
  // The PARENT spelling of the key (sessionKeyedHomePath): the drivers
  // record settledPrivateHomePath(<run-shaped dir>, id), which is the
  // same directory; passing the parent to that helper would look one
  // directory too high (review round 412, blocker).
  const hermeticSessionKey = (parent: string): string =>
    resumeId !== undefined ? sessionKeyedHomePath(parent, resumeId) : parent;
  const geminiStrict = isGeminiStrictSession({ agent: agentId, hermetic, callerHome: options.harnessHome !== undefined,
    sandboxed: Boolean(options.sandbox), strict: options.sandboxStrict === true, trust: sandboxTrust });
  const qwenBrand = (): string => turnAgentStateRoot("qwen", passthroughEnv);
  const qwenOwnHome = Boolean(options.sandbox) &&
    (experimentProjectSettings || sandboxIsStrict({ strict: options.sandboxStrict === true, trust: sandboxTrust }));
  const harnessHome =
    options.harnessHome !== undefined ? options.harnessHome : agentId === "codex"
      ? hermetic
        ? hermeticSessionKey(join(codexHome(), ".codemux-hermetic"))
        : codexOverride !== null
          ? resumeId !== undefined
            ? codexSessionProviderHomePath(codexHome(), codexOverride.baseUrl, resumeId)
            : codexProviderSessionsParent(codexHome())
          : codexHome()
      : agentId === "agy"
        ? hermetic
          ? resumeId !== undefined
            ? join(
                hermeticSessionKey(join(dirname(agyHarnessHome()), ".codemux-isolation-probes")),
                ".gemini",
                "antigravity-cli"
              )
            : join(dirname(agyHarnessHome()), ".codemux-isolation-probes")
          : agyHarnessHome()
        : agentId === "opencode"
          ? hermetic
            ? hermeticSessionKey(join(opencodeHarnessHome(), ".codemux-hermetic"))
            : opencodeHarnessHome()
          : agentId === "aider"
            ? // A hermetic aider session's recorded home is the
              // session-keyed directory under
              // `~/.aider/.codemux-hermetic` (the codex/kimi rule); a
              // fresh session's cover is the parent every keyed path
              // sits under.
              hermetic
              ? hermeticSessionKey(join(aiderHarnessHome(), ".codemux-hermetic"))
              : aiderHarnessHome()
            : agentId === "kimi"
              // A strict session has a private home too (src/kimi-run-policy.ts).
              ? hermetic || enablePlaywrightMcp || (Boolean(options.sandbox) && (options.sandboxStrict === true || sandboxTrust === "untrusted"))
                ? resumeId !== undefined
                  ? kimiPrivateBrandHome(
                      hermeticSessionKey(
                        join(kimiHarnessHome(passthroughEnv), ".codemux-hermetic")
                      )
                    )
                  : join(kimiHarnessHome(passthroughEnv), ".codemux-hermetic")
                : kimiHarnessHome(passthroughEnv)
              : isTurnAgent(agentId)
                // A Qwen session that runs from a home of its own
                // (qwenResumeSessionHome) pins both Qwen directories
                // there, so no redirect reaches its store: it records
                // the brand root that home is keyed under.
                ? agentId === "qwen" && qwenOwnHome
                  ? qwenBrand()
                  : agentId === "qwen" || !(hermetic || geminiStrict)
                    ? turnAgentHarnessHome(agentId, passthroughEnv, workdir)
                    : hermeticSessionKey(turnAgentHermeticParent(agentId, passthroughEnv))
              : claudeSessionId !== undefined &&
                  (hermetic || experimentProjectSettings)
                ? projectSettingsSessionDirPath(
                    projectSettingsConfigRoot(process.env),
                    claudeSessionId
                  )
                : claudeFamilyHarnessHome(passthroughEnv);
  // The provider identity every record carries and the resume guard
  // pins (review D3, security): the override's base URL, or null for
  // the operator's own login — recorded and compared in the
  // IDENTITY form (query and fragment stripped, review D10,
  // security: a gateway key can ride the query, and the value goes
  // to disk and into refusal messages). validateRunRequest above
  // refused every half-configured override the four override-capable
  // session agents accept (zai and agy refuse overrides outright),
  // so a non-null override here always carries its base URL.
  const providerBaseUrl =
    override?.baseUrl !== undefined
      ? providerIdentityBaseUrl(override.baseUrl)
      : null;
  PROVIDER_NET_SESSION.on = Boolean(options.sandbox && options.sandboxProviderNet);
  const resumeProbe: ResumeProbe = {
    agent: agentId,
    harnessHome,
    callerOwnedHome: options.harnessHome !== undefined,
    autonomy,
    sandboxed: Boolean(options.sandbox),
    sandboxStrict: Boolean(options.sandboxStrict),
    sandboxNoLoginStore: Boolean(options.sandbox && options.sandboxNoLoginStore),
    sandboxLoginStore: effectiveLoginStoreGrant({ sandboxed: Boolean(options.sandbox), loginStore: options.sandboxLoginStore, noLoginStore: options.sandboxNoLoginStore, trust: sandboxTrust }),
    sandboxLoginStoreTyped: sandboxLoginStoreTyped === true,
    sandboxTrust,
    sandboxNoNet,
    sandboxScrubEnv,
    sandboxBlock,
    cwd: workdir,
    rebindCwd: options.rebindCwd === true,
    sandboxProviderNet: Boolean(options.sandbox && options.sandboxProviderNet),
    passEnv: passthroughEnv,
    playwrightMcp: enablePlaywrightMcp,
    providerBaseUrl,
    hermetic,
    projectSettings: experimentProjectSettings,
  };
  if (resumeId !== undefined) {
    const lookup = lookupForResume(registryPath, resumeId, resumeProbe);
    exitOnResumeRefusal(resumeId, registryPath, lookup);
    // The launch runs with the grant the record allows, not the request:
    // a configured default never widens a recorded session and never
    // refuses it (resumedLoginStoreGrant). The drivers and the sandbox
    // both read these two objects after this point.
    if (lookup.outcome === "ok") {
      const grant = resumedLoginStoreGrant(lookup.entry, resumeProbe);
      options.sandboxLoginStore = grant;
      if (sandboxOptions !== undefined) {
        if (grant) sandboxOptions.loginStore = true;
        else delete sandboxOptions.loginStore;
      }
    }
    // The one resume check the registry cannot make: a hermetic
    // session's transcript lives in its private home (the recorded
    // harness_home — the claude family's config directory, the
    // codex/kimi/agy settled key), and a home removed by --final or
    // the stale sweep takes the transcript with it. Refused as policy
    // (78) — the entry is trustworthy, the state behind it is gone.
    // OpenCode keeps its native database in its session-keyed home.
    // A plain session of any agent has no private home to check.
    const sessionKeyedHome =
      options.harnessHome !== undefined ? harnessHome
      : claudeSessionId !== undefined && (hermetic || experimentProjectSettings) ? harnessHome
      : agentId === "codex" && hermetic ? harnessHome
      : agentId === "kimi" && (hermetic || enablePlaywrightMcp || (Boolean(options.sandbox) && (options.sandboxStrict === true || sandboxTrust === "untrusted"))) ? harnessHome
      : agentId === "agy" && hermetic ? harnessHome
      // The hermetic aider session's private home carries the history
      // file (cli-drivers.ts opens it settled): removed by --final or
      // the stale sweep, the transcript is gone with it.
      : agentId === "opencode" && hermetic ? harnessHome
      : agentId === "aider" && hermetic ? harnessHome
      : agentId === "qwen" ? qwenResumeSessionHome({ brandHome: qwenBrand(), sessionId: resumeId, sandboxed: Boolean(options.sandbox),
        projectSettings: experimentProjectSettings, strict: sandboxIsStrict({ strict: options.sandboxStrict === true, trust: sandboxTrust }) })
      // The five hermetic-capable second-wave agents with a home
      // (turn-driver-homes.ts); a plain or hermetic qwen session keeps none.
      // A strict Gemini session keeps its store in a home of its own too.
      : isTurnAgent(agentId) && (hermetic || geminiStrict) ? harnessHome
      : null;
    if (sessionKeyedHome !== null && !existsSync(sessionKeyedHome)) {
      exitWithCode(
        78,
        options.harnessHome !== undefined
          ? `cannot resume session ${resumeId}: its caller-owned --harness-home is missing; restore its transcript before resuming`
          : `cannot resume session ${resumeId}: its private config directory (${sessionKeyedHome}) ` +
          "is missing -- removed by --final or the stale sweep -- and the session's " +
          "transcript with it"
      );
    }
  }

  // Design §4.8 rule 2, the start-time half: the registry the
  // resume guards rest on must not sit inside a directory the
  // child can write — the cwd and the harness home are the
  // writable set codemux can compute for a session (sessions
  // expose no --add-dir). On the default paths this refuses every
  // `--cwd ~` session. A resume is judged first: the registry's
  // own containment guard (rule 3) refuses it 78 like every other
  // resume guard, and this 64 is the fresh session's refusal
  // (review live23: it ran first and made rule 3 unreachable).
  if (registryInside(registryPath, workdir) || registryInside(registryPath, harnessHome)) {
    usageError(
      `the session registry (${registryPath}) sits inside the working ` +
        "directory or harness home, where the harness could rewrite it; " +
        "choose a --cwd outside the registry's path"
    );
  }
  // Identity is settled above from the operator's endpoint. From here the
  // launch code delivers the meter's address in its place (session-meter.ts).
  const sessionMeter = adapter === undefined ? null : openSessionMeter(adapter, {
    model, maxBudgetUsd, runLike, overrides: [override, codexOverride], registryPath, resumeId, printOnly: Boolean(options.printSandbox),
    networkRestricted: sandboxOptions !== undefined && (sandboxNoNet || sandboxTrust === "untrusted" || Boolean(options.sandboxProviderNet) || sandboxRestrictsNetwork(sandboxOptions)),
  });
  return {
    sessionMeter,
    registryPath,
    codexHome,
    codexOverride,
    resumeId,
    claudeSessionId,
    harnessHome,
    providerBaseUrl,
    resumeProbe,
  };
}
