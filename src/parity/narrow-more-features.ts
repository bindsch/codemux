/** The second set of narrow cells (see narrow-features.ts for the model).
 * These record the harness-bound refusals of src/ that no cell recorded,
 * the conditions that supported notes stated, and the findings of the
 * parity audits that had no cell (2026-12-23). Their gaps are in
 * declarations-narrow-refusals.ts, -notes.ts and -audit.ts. */
export const REFUSAL_NARROW_FEATURES = [
  "run.experiment-mcp.print-sandbox", "run.experiment-mcp.any-spec", "run.experiment-mcp.restricted-network",
  "run.experiment-mcp.any-machine-configuration", "run.max-budget-usd.with-compaction",
  "run.provider-override.without-model", "run.provider-override.base-url-with-query",
  "run.playwright-mcp.restricted-network", "run.playwright-mcp.any-project",
  "run.playwright-mcp.any-install-path", "run.playwright-mcp.every-autonomy",
  "run.experiment-project-settings.without-hermetic",
  "run.tools-none.unsandboxed", "run.experiment-project-settings.with-token-caps", "run.experiment-project-settings.any-directory",
  "run.hermetic.any-login-store", "run.hermetic.with-remote-login-configuration", "run.hermetic.any-cwd.every-install-form",
  "run.effort.any-model-and-level",
  "run.tools-none.every-version", "run.tools-none.with-operator-channels", "run.tools-none.plain.any-cwd",
  "run.tools-none.plain.with-remote-login-configuration", "run.tools-none.plain.with-workspace-execution-settings",
  "session.tools.change-on-resume", "session.tools.plain.at-launch", "session.tools.untrusted-sandbox", "session.tools.every-version",
  "check.isolation-probe", "run.entry-choice",
  // What the own-configuration route of Aider, Goose and OpenHands still refuses (src/own-route.ts).
  "run.own-login.aws-signed-provider", "run.own-login.credential-beyond-a-key", "run.own-login.aider-extra-params",
  "run.own-login.second-provider", "run.own-login.every-request-path", "run.hermetic.own-login.keyring-only-key",
  "run.max-budget-usd.unconfigured-harness", "run.hermetic.unconfigured-harness",
] as const;

export const NOTE_NARROW_FEATURES = [
  "check.experiment-mcp.own-login", "check.experiment-mcp.unchanged-schema",
  "run.experiment-mcp.model-request-evidence", "check.experiment-mcp.model-request-evidence",
  "run.sandbox-strict.every-route-shown-live", "run.sandbox-strict.older-scode", "run.sandbox-strict.without-operator-configuration",
  "check.sandbox-strict.every-route-shown-live", "check.sandbox-strict.older-scode", "check.sandbox-strict.without-operator-configuration",
  "session.sandbox-strict.every-route-shown-live", "session.sandbox-strict.older-scode", "session.sandbox-strict.without-operator-configuration",
  "tui.sandbox-strict.every-route-shown-live", "tui.sandbox-strict.older-scode", "tui.sandbox-strict.without-operator-configuration",
  "run.cost.cost-usd-field", "run.answer-complete.every-version", "run.effort.none-native.own-login",
  "run.experiment-project-settings.full-scope", "run.experiment-project-settings.shown-live-in-full",
  "session.experiment-project-settings.full-scope", "session.experiment-project-settings.any-directory",
  "session.experiment-project-settings.every-autonomy", "session.experiment-project-settings.shown-live-in-full",
  "session.playwright-mcp.with-hermetic", "session.playwright-mcp.every-autonomy",
  "session.harness-home.mixed-credential-stores",
  "check.provider-override.served-model.own-login", "check.provider-override.served-model.restricted-network",
  "check.provider-override.served-model.always-named",
  "run.served-model-evidence.restricted-network", "run.served-model-evidence.always-named",
  "session.usage.all-token-fields", "session.usage.cost", "session.usage.every-turn",
  "session.rebind-cwd.keeps-usage", "session.rebind-cwd.shown-live-on-own-login",
] as const;

export const AUDIT_NARROW_FEATURES = [
  "check.tui.startup-dialogs", "run.provider-override.multi-agent-and-store-switches", "run.shared-login-concurrency-limit",
  "run.max-budget-usd.stops-before-overspend", "run.max-budget-usd.without-model", "run.no-web.keeps-other-tools", "session.hermetic.no-workspace-rules",
  "session.interrupt.shown-live", "session.permission-policy-deny.model-sees-denial",
  "run.quota-gate", "run.autonomy.equivalent-grants",
  "run.sandbox-login-store.grants-os-store", "run.sandbox-scrub-env.every-credential-route",
  "session.driver.capabilities-shown-by-events", "run.sandbox-strict.keeps-model-preference",
  // Web access per autonomy level, from live runs (src/parity/reasons-web-access.ts).
  "run.web-fetch.read-only", "run.web-fetch.low", "run.web-fetch.medium", "run.web-fetch.high",
  "run.web-search.read-only", "run.web-search.low", "run.web-search.medium", "run.web-search.high",
] as const;

export const MORE_NARROW_FEATURES = [...REFUSAL_NARROW_FEATURES, ...NOTE_NARROW_FEATURES, ...AUDIT_NARROW_FEATURES] as const;
export type RefusalNarrowFeature = (typeof REFUSAL_NARROW_FEATURES)[number];
export type NoteNarrowFeature = (typeof NOTE_NARROW_FEATURES)[number];
export type AuditNarrowFeature = (typeof AUDIT_NARROW_FEATURES)[number];
export type MoreNarrowFeature = (typeof MORE_NARROW_FEATURES)[number];
