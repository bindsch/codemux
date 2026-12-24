import type { AgentId } from "../types.js";
import { gap, type NarrowCell } from "./narrow-features.js";
import type { AuditNarrowFeature } from "./narrow-more-features.js";
import { CURSOR_LOW_EDIT, WEB_ACCESS_NARROW } from "./reasons-web-access.js";

const ALL: readonly AgentId[] = ["agy", "aider", "claude", "cline", "codex", "copilot", "cursor", "droid", "goose", "gemini", "kimi", "opencode", "openhands", "pi", "qwen", "zai"];
const except = (...agents: AgentId[]): AgentId[] => ALL.filter((agent) => !agents.includes(agent));

/** Cells for the findings of the 2026-12-23 parity audits that had no
 * cell. Where a gap says "not recorded" or "not audited", nobody has
 * established the behavior: the cell stays a gap until someone does. */
export const AUDIT_NARROW: Readonly<Record<AuditNarrowFeature, NarrowCell>> = {
  "check.tui.startup-dialogs": {
    means: "check --tui knows the harness's startup dialogs: it answers them, or stops with the dialog's name.",
    gaps: [gap(["cursor", "kimi", "opencode", "openhands", "pi", "qwen"], "The probe has no dialog table for this harness, and no record shows that its TUI starts without one.",
      "no startup dialog table", "src/tui-probe-screen.ts", "const CLAUDE_DIALOGS: readonly TuiDialog[]")],
  },
  "run.provider-override.multi-agent-and-store-switches": {
    means: "The provider override has switches for the harness's multi-agent tools and for response storage at the endpoint.",
    gaps: [gap(except("codex"), "The two switches exist for Codex only (CODEMUX_CODEX_PROVIDER_MULTI_AGENT, CODEMUX_CODEX_PROVIDER_STORE). Whether another harness sends such requests to an override endpoint is not recorded.",
      "no such setting", "src/codex-provider/config.ts", "CODEMUX_CODEX_PROVIDER_MULTI_AGENT")],
  },
  "run.shared-login-concurrency-limit": {
    means: "Concurrent launches on one shared login are limited or guarded, so that they cannot end the login.",
    gaps: [gap(except("claude"), "The slot limit (claudeSharedLoginConcurrency) and the refresh guard exist for Claude on macOS only. Whether concurrent launches can end another harness's login is not recorded.",
      "no limit and no guard", "src/claude-shared-login.ts", "claudeSharedLoginConcurrency")],
  },
  "run.max-budget-usd.stops-before-overspend": {
    means: "A spend limit stops the run before the request that would cross it.",
    gaps: [
      gap(["agy", "cursor", "kimi"], "The limit is kept by reading the harness's own records while it runs (for Kimi on its own login; its override route has the meter), so the run stops after the request that crossed the limit was paid.",
        "stops after the crossing request", "src/adapters/cursor-spend.ts", "name a model with a list price or drop the limit"),
      gap(["pi"], "Pi's own limit is a soft cap that Pi checks between turns.",
        "stops after the crossing turn", "src/adapters/pi.ts", "Pi USD budgets require native model prices"),
      gap(["claude", "zai"], "The limit is the harness's own flag; where it stops relative to the crossing request is not recorded.",
        "not recorded", "src/adapters/base-validate.ts", "has no spend limit flag"),
    ],
  },
  "run.max-budget-usd.without-model": {
    means: "A spend limit is kept on a run that names no model.",
    gaps: [gap(["opencode"], "OpenCode's limit is kept by codemux's provider meter, which must know the model's endpoint before the launch. With no --model and no single login in OpenCode's store that settles it, the limit is refused.",
      "opencode has no spend limit flag; --max-budget-usd is unsupported", "src/adapters/opencode.ts", "opencodeDefaultRouteUpstream(request?.model")],
  },
  "run.no-web.keeps-other-tools": {
    means: "--no-web removes the web tools and nothing else.",
    gaps: [
      gap(["goose"], "Goose's web tools come from its skills extension, which --no-web turns off as a whole, the operator's skills included.",
        "the skills extension is off", "src/adapters/goose.ts", "--no-web turns the skills extension off"),
      gap(["agy"], "The run's agent leaves out the subagent tools too, because a subagent declares the web search tool itself.",
        "no subagent tools", "src/parity/reasons-run-w2.ts", "The subagent tools are left out too"),
      gap(["opencode"], "The run starts a fresh primary agent with web and subagent tools denied.",
        "no subagent tools", "src/parity/declarations-run.ts", "Uses a fresh primary agent with web and subagent tools denied"),
    ],
  },
  "session.hermetic.no-workspace-rules": {
    means: "A hermetic session loads no rule files from the workspace.",
    gaps: [gap(["codex"], "codex app-server has no option to ignore rules, so a hermetic Codex session still loads the workspace's .codex/rules.",
      "the workspace's .codex/rules load", "src/parity/declarations-session.ts", ".codex/rules")],
  },
  "session.interrupt.shown-live": {
    means: "An interrupt and the resume after it were shown live on the harness's own login.",
    gaps: [
      gap(["cursor"], "The resume after an interrupt is not yet shown live.",
        "no live proof", "src/parity/declarations-session.ts", "not yet shown live"),
      gap(["droid"], "Without a Factory login the session cannot be resumed, and the interrupt was not run live on one.",
        "no live proof", "src/parity/reasons-run-carriers.ts", "Where no Factory login exists"),
    ],
  },
  "session.permission-policy-deny.model-sees-denial": {
    means: "Under --permission-policy deny the model's tool call is answered with a denial it can read.",
    gaps: [
      gap(["droid"], "Droid has no permission channel to answer, so the tools are removed; the model sees no denial, and in the live run it claimed the write.",
        "no denial reaches the model", "src/parity/declarations-session.ts", "claimed the write"),
      gap(["cursor"], "The harness has no permission channel to answer, so codemux removes the tools; the model sees no denial.",
        "no denial reaches the model", "src/session/cli-agents.ts", "no permission channel: the headless loop answers interaction queries"),
      gap(["goose"], "Goose asks the caller only in its approve mode (--auto low). A deny session runs every turn in chat mode instead, so the model sees no denial.",
        "no denial reaches the model", "src/session/cli-agents.ts", "--permission-policy deny runs every turn in chat mode instead"),
      gap(["qwen"], "Qwen Code asks the caller only where its approval mode asks (--auto low). A deny session removes the tools at every level instead, so the model sees no denial.",
        "no denial reaches the model", "src/session/cli-agents.ts", "--permission-policy deny removes the tools instead"),
    ],
  },
  "run.quota-gate": {
    means: "The quota gate measures the harness's spend before a launch.",
    gaps: [gap(["aider", "goose", "openhands", "pi"], "usagemux has no client for the harness (its client list, read on 2026-12-23), so the gate reports the usage as not measured and the launch proceeds.",
      "usage not measured; spends from its configured provider", "src/quota-gate.ts", "usage not measured; spends from its configured provider")],
  },
  "run.sandbox-login-store.grants-os-store": {
    means: "--sandbox-login-store on run, check, session and the TUI lets the sandboxed harness reach its login in the operating system's login store.",
    gaps: [gap(except("claude", "agy"), "The option is accepted and grants nothing: codemux has a login-store grant for Claude and agy on macOS only. Cursor keeps its login in the operating system's store by default; for the other harnesses nobody has recorded where the login is kept or shown that it works sandboxed without a grant.",
      "no grant", "src/sandbox-login-policy.ts", "return options?.agentId === \"claude\" && !env.ANTHROPIC_BASE_URL?.trim() &&")],
  },
  "run.sandbox-scrub-env.every-credential-route": {
    means: "--sandbox-scrub-env was checked for the harness: its credential still reaches it, or the launch is refused with the reason.",
    gaps: [gap(ALL, "The option is declared as independent of the harness. What it does depends on the scode version and on how each harness's credential travels (environment variable, file, login store), and nobody has checked it per harness.",
      "not audited", "src/sandbox-login-policy.ts", "const SCRUBBED_CREDENTIAL_ENV = new Set([")],
  },
  "session.driver.capabilities-shown-by-events": {
    means: "The session capabilities a driver declares (deltas, file changes, usage, steer, permissions) were checked against the events a live session emits.",
    gaps: [gap(ALL, "The session capability cells rest on each driver's declared capability table. No test and no live record compares the table with the events of a session.",
      "not audited", "src/session/protocol.ts", "usage_stream")],
  },
  "run.sandbox-strict.keeps-model-preference": {
    means: "A strict launch keeps the model the operator configured in the harness.",
    gaps: [gap(["opencode"], "A strict OpenCode launch runs from a private home; when the operator's model preference cannot be carried over it is left out with a warning.",
      "Warning: strict opencode launch keeps no model preference", "src/opencode-strict-runtime.ts", "Warning: strict opencode launch keeps no model preference")],
  },
  "run.autonomy.equivalent-grants": {
    means: "Each of the four autonomy levels grants the same things on every harness.",
    gaps: [gap(["cursor"], CURSOR_LOW_EDIT, "writePermissionDenied", "src/parity/reasons-web-access.ts", "Blocked by permissions configuration"),
      gap(except("cursor"), "run.autonomy.all-four records that the four levels are accepted. What each level lets the harness do (which tools, which writes, which network use) was not compared across harnesses.",
      "not audited", "src/parity/declarations-run.ts", "run.autonomy.all-four")],
  },
  ...WEB_ACCESS_NARROW,
};
