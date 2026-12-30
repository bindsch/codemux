import type { BaseAdapter, RunContext } from "../adapters/base.js";
import type { ProviderOverride } from "../provider-override.js";
import { isCredentialEnvName, type SandboxOptions } from "../sandbox.js";
import type { AgentId, RunRequest } from "../types.js";
import { claudeTokenEnv, readClaudeToken } from "../claude-token.js";
import { callerHarnessHomeAuthEnvironment } from "./harness-home.js";

/** Spawn preparation and every turn share this environment builder. */
export interface SessionEnvironmentBuilder {
  (context: RunContext | undefined): {
    runEnv: Record<string, string>;
    env: Record<string, string>;
  };
}

/** Resolve credentials after resume guards, using each launch's context. */
export function prepareSessionEnvironment({
  adapter, runLike, passthroughEnv, sandboxed, sandboxOptions, override, callerHomeAgent, harnessHome, printOnly,
}: {
  adapter: BaseAdapter;
  runLike: RunRequest;
  passthroughEnv: string[];
  sandboxed: boolean;
  sandboxOptions: SandboxOptions | undefined;
  override: ProviderOverride | null;
  callerHomeAgent?: AgentId;
  harnessHome?: string | undefined;
  printOnly?: boolean;
}): { needsKeepEnvPreflight: boolean; auth: Record<string, string>; buildSessionEnvironment: SessionEnvironmentBuilder } {
  // Scrubbing must preserve both provider overrides and credentials the
  // adapter injects. Resolve them here, after resume guards, so a missing
  // credential cannot replace the policy refusal for a foreign session.
  const nativeAuth = callerHomeAgent === undefined ? {} : callerHarnessHomeAuthEnvironment(callerHomeAgent, process.env);
  const scrubbed = sandboxed && (sandboxOptions?.scrubEnv === true || sandboxOptions?.trust === "untrusted");
  // Read once for the whole session. A caller home's own key survives the scrub.
  const claudeToken = adapter.id === "claude" && Object.keys(nativeAuth).length === 0
    ? readClaudeToken(process.env, {
      passthroughEnv, scrubbed, printOnly, harnessHome, projectSettings: runLike.experimentProjectSettings,
      privateConfig: runLike.hermetic, note: (line) => console.error(line),
    }) : null;
  const auth = { ...nativeAuth, ...claudeTokenEnv(claudeToken) };
  const needsKeepEnvPreflight = scrubbed &&
    (override !== null || Object.keys({ ...auth, ...adapter.getEnv() }).some(isCredentialEnvName));
  const buildSessionEnvironment: SessionEnvironmentBuilder = (context) => {
    const runEnv = { ...auth, ...adapter.getRunEnv(runLike, claudeToken === null ? context : { ...context, claudeToken }) };
    return { runEnv, env: adapter.buildExecutionEnv(runEnv, passthroughEnv) };
  };
  return { needsKeepEnvPreflight, auth, buildSessionEnvironment };
}
