import type { AgentId } from "../types.js";
import { RUN_NARROW } from "./declarations-narrow-run.js";
import { gap, type NarrowCell, type NarrowGap } from "./narrow-features.js";
import type { NoteNarrowFeature } from "./narrow-more-features.js";

const strict = "src/parity/reasons-strict.ts";
const session = "src/parity/declarations-session.ts";
const run = "src/parity/declarations-run.ts";
const TUI_ALL: readonly AgentId[] = ["agy", "aider", "claude", "cline", "codex", "copilot", "cursor", "droid", "goose", "gemini", "kimi", "opencode", "openhands", "pi", "qwen", "zai"];
const STRICT_ROUTE: readonly AgentId[] = ["aider", "cline", "copilot", "droid", "goose", "openhands", "pi", "qwen"];

/** The three conditions the strict-sandbox notes state, per command. */
function strictCells(surface: "run" | "check" | "session" | "tui"): [NarrowCell, NarrowCell, NarrowCell] {
  const what = surface === "tui" ? "A strict TUI" : surface === "session" ? "A strict session" : `A strict ${surface}`;
  const route: NarrowGap[] = [
    gap(surface === "tui" ? [...STRICT_ROUTE, "opencode"] : STRICT_ROUTE,
      "The live proof ran through a provider override, because the probe machines hold no login for the harness; the launch on the harness's own login was not shown live.",
      "no live proof on the harness's own login", strict, "through the provider override"),
    gap(["gemini"], "The live proof ran against a loopback stand-in provider, with no model and no Google login; the login path has fixture coverage only.",
      "no live proof on the harness's own login", strict, "has fixture coverage only"),
  ];
  if (surface !== "tui") route.push(gap(["kimi"], "The live proof used Kimi's standalone install; the npm package form has fixture coverage only.",
    "no live proof for the npm package form", strict, "has fixture coverage only"));
  const olderScode: AgentId[] = ["agy", "cursor", "gemini", "opencode"];
  const configuration: AgentId[] = surface === "tui" ? ["aider", "claude", "codex", "zai"] : ["claude", "codex", "zai"];
  const scode = surface === "tui"
    ? [gap(olderScode, "The strict launch needs a read-only grant, which scode has from 0.6.7, and on macOS a strict TUI needs scode 0.7.1; an older scode refuses the launch with exit 64.",
        "requires scode 0.6.7 or newer", strict, "Requires scode 0.6.7 or newer"),
      gap(TUI_ALL.filter((agent) => !olderScode.includes(agent)), "On macOS a strict TUI needs scode 0.7.1 or newer; an older scode refuses the launch with exit 64.",
        "requires scode 0.7.1 or newer", "src/cli-runtime/strict-tui-scode-floor.ts", "SCODE_STRICT_TUI_DARWIN_MINIMUM_VERSION = \"0.7.1\"")]
    : [gap(olderScode, "The strict launch needs a read-only grant, which scode has from 0.6.7; an older scode refuses the launch with exit 64.",
        "requires scode 0.6.7 or newer", strict, "Requires scode 0.6.7 or newer")];
  return [
    { means: `${what} was shown live on the harness's own login and for every install form codemux supports.`, gaps: route },
    { means: `${what} works with every scode version codemux accepts for a sandboxed launch.`,
      gaps: scode },
    { means: `${what} runs the operator's usual setup without an entry in the sandboxAllowRo configuration list.`,
      gaps: [gap(configuration, "Programs the harness starts from outside the project and its own state (hook programs; for the Aider TUI, files its read list names) are not granted by strict and need the sandboxAllowRo list.",
        "a hook program outside the project cannot be read", strict, "need the sandboxAllowRo configuration list")] },
  ];
}
const [runRoute, runScode, runConfig] = strictCells("run");
const [checkRoute, checkScode, checkConfig] = strictCells("check");
const [sessionRoute, sessionScode, sessionConfig] = strictCells("session");
const [tuiRoute, tuiScode, tuiConfig] = strictCells("tui");

const NO_DOLLAR_COST = gap(["agy", "cursor", "kimi", "copilot", "droid", "gemini", "openhands", "qwen"],
  "The harness reports no dollar cost, so cost_usd stays null; where codemux has an estimate it is in cost_estimate_usd.",
  "cost_usd: null", "src/parity/reasons-meter-route.ts", "The harness reports no dollar cost, so cost_usd stays null");
const SCOPE: readonly NarrowGap[] = [
  gap(["aider"], "Codemux passes six keys of the project's .aider.conf.yml as flags; every other key, the project's .env and its model files are left out and named on stderr.",
    "the other keys are left out", "src/parity/reasons-run-aider.ts", "`chat-language` as flags"),
  gap(["cursor"], "The project's allow and deny lists load; project hooks, servers, agents and plugins are refused.",
    "project hooks, servers, agents and plugins stay refused", run, "project hooks, servers, agents and plugins stay refused"),
  gap(["pi"], "Project extensions load at medium and high autonomy only.",
    "no project extensions below medium", run, "project extensions load at medium and high autonomy only"),
];
const SHOWN = (file: string): readonly NarrowGap[] => [
  gap(["droid", "goose", "pi", "qwen"], "The live proof ran through a provider override; the harness's own login was not shown live.",
    "no live proof on the harness's own login", file, "through the provider override"),
  gap(["agy"], "The live proof showed the project's file loading; the half that shows the operator's file staying out was not planted on the shared probe host.",
    "the operator half was not shown live", file, "The operator half was not planted"),
];

/** Cells for the conditions that supported notes stated (2026-12-23).
 * A gap's pin is the sentence of the note, or the code it describes. */
export const NOTE_NARROW: Readonly<Record<NoteNarrowFeature, NarrowCell>> = {
  "check.experiment-mcp.own-login": {
    means: "check --experiment-mcp runs on the harness's own login, with no provider override.",
    gaps: RUN_NARROW["run.experiment-mcp.own-login"].gaps,
  },
  "check.experiment-mcp.unchanged-schema": {
    means: "check --experiment-mcp shows the model the server's tools and results unchanged, with no accept_harness entry in the specification.",
    gaps: RUN_NARROW["run.experiment-mcp.unchanged-schema"].gaps,
  },
  "run.experiment-mcp.model-request-evidence": {
    means: "The experiment record shows what the model received, read between the harness and the model.",
    gaps: [gap(["cursor"], "The model runs on Cursor's servers, so codemux cannot read the request; the record stops at the Cursor client's tool call and result.",
      "boundary cursor-client-tool-result", run, "the delivery records name the boundary cursor-client-tool-result")],
  },
  "check.experiment-mcp.model-request-evidence": {
    means: "The experiment check shows what the model received, read between the harness and the model.",
    gaps: [gap(["cursor"], "The model runs on Cursor's servers, so codemux cannot read the request; the record stops at the Cursor client's tool call and result.",
      "boundary cursor-client-tool-result", run, "the delivery records name the boundary cursor-client-tool-result")],
  },
  "run.sandbox-strict.every-route-shown-live": runRoute,
  "run.sandbox-strict.older-scode": runScode,
  "run.sandbox-strict.without-operator-configuration": runConfig,
  "check.sandbox-strict.every-route-shown-live": checkRoute,
  "check.sandbox-strict.older-scode": checkScode,
  "check.sandbox-strict.without-operator-configuration": checkConfig,
  "session.sandbox-strict.every-route-shown-live": sessionRoute,
  "session.sandbox-strict.older-scode": sessionScode,
  "session.sandbox-strict.without-operator-configuration": sessionConfig,
  "tui.sandbox-strict.every-route-shown-live": tuiRoute,
  "tui.sandbox-strict.older-scode": tuiScode,
  "tui.sandbox-strict.without-operator-configuration": tuiConfig,
  "run.cost.cost-usd-field": {
    means: "cost_usd carries the run's dollar cost on every login, zero included.",
    gaps: [
      NO_DOLLAR_COST,
      gap(["aider"], "Aider reports a positive cost; a zero stays unknown, because a model without a price also reports zero.",
        "cost_usd: null", run, "zero stays unknown"),
      gap(["codex"], "Codex reports a cost for a subscription login; an API-key login, a custom provider and a read the network denies leave it null.",
        "cost_usd: null", "src/parity/reasons-run.ts", "unavailable API-key/custom-provider pricing"),
    ],
  },
  "run.answer-complete.every-version": {
    means: "The answer is complete on every version of the harness that codemux accepts.",
    gaps: [gap(["agy"], "The complete answer is built from stream frames that agy has from 1.5.25; an older agy's stream carries no text, and the answer is the result's response alone.",
      "the last message alone", "src/parity/reasons-run-answer.ts", "Needs agy 1.5.25 or later")],
  },
  "run.effort.none-native.own-login": {
    means: "--effort none turns thinking off on the harness's own login.",
    gaps: [gap(["agy"], "agy has no off switch: codemux's provider meter writes a thinking budget of 0 on a provider-override run only. On agy's own login none is dropped with a warning.",
      "--effort none: no effort setting was sent", "src/parity/reasons-agy-route.ts", "agy itself has no off switch")],
  },
  "run.experiment-project-settings.full-scope": { means: "--experiment-project-settings loads everything the project's own settings hold.", gaps: SCOPE },
  "run.experiment-project-settings.shown-live-in-full": {
    means: "--experiment-project-settings was shown live on the harness's own login, for the project's file and for the operator's file staying out.",
    gaps: [...SHOWN(run).slice(0, 1), gap(["agy"], "The live proof showed the project's file loading; the half that shows the operator's file staying out was not planted on the shared probe host.",
      "the operator half was not shown live", "src/parity/declarations-run-agy.ts", "The operator half was not planted")],
  },
  "session.experiment-project-settings.full-scope": { means: "A session with --experiment-project-settings loads everything the project's own settings hold.", gaps: SCOPE },
  "session.experiment-project-settings.any-directory": {
    means: "A session with --experiment-project-settings runs in any working directory, whatever its ancestors hold.",
    gaps: [gap(["agy", "droid", "goose", "pi"], "The harness loads project files from every ancestor directory, so a working directory below one that holds them is refused.",
      "--experiment-project-settings refuses a working directory below", "src/cwd-project-settings.ts", "refuses a working directory below")],
  },
  "session.experiment-project-settings.every-autonomy": {
    means: "A session with --experiment-project-settings is accepted at every autonomy level.",
    gaps: RUN_NARROW["run.experiment-project-settings.every-autonomy"].gaps,
  },
  "session.experiment-project-settings.shown-live-in-full": {
    means: "A session with --experiment-project-settings was shown live on the harness's own login, for the project's file and for the operator's file staying out.",
    gaps: [gap(["droid", "goose", "pi", "qwen"], "The live proof ran through a provider override; the harness's own login was not shown live.",
      "no live proof on the harness's own login", session, "through the provider override"),
    gap(["agy"], "The half that shows the operator's file staying out was not planted on the shared probe host.",
      "the operator half was not shown live", session, "The operator half was not planted")],
  },
  "session.playwright-mcp.with-hermetic": {
    means: "A session accepts --enable-playwright-mcp together with --hermetic.",
    gaps: [gap(["agy", "claude", "opencode", "zai"], "The session's Playwright carrier and its hermetic home exclude each other, so the pair is refused.",
      "cannot combine with hermetic mode", session, "hermetic mode")],
  },
  "session.playwright-mcp.every-autonomy": {
    means: "A session accepts --enable-playwright-mcp at every autonomy level.",
    gaps: [
      gap(["agy", "aider", "claude", "codex", "gemini", "goose", "kimi", "opencode", "openhands", "pi", "qwen", "zai"], "Only --auto low is accepted.",
        "--enable-playwright-mcp requires --auto low for sessions", "src/session/cli-request.ts", "--enable-playwright-mcp requires --auto low for sessions"),
      gap(["cline", "copilot", "droid"], "Only --auto medium and high are accepted.",
        "sessions requires --auto medium or high", "src/session/cli-request.ts", "sessions requires --auto medium or high"),
      gap(["cursor"], "Only --auto high is accepted.",
        "--enable-playwright-mcp for cursor sessions requires --auto high", "src/session/cli-request.ts", "--enable-playwright-mcp for cursor sessions requires --auto high"),
    ],
  },
  "session.harness-home.mixed-credential-stores": {
    means: "--harness-home works when the caller's home holds logins in more than one credential store.",
    gaps: [gap(["agy", "aider", "copilot", "cursor", "droid", "gemini", "goose", "kimi", "opencode", "openhands", "pi", "qwen"],
      "A caller home with mixed credential stores needs a provider override.",
      "requires a provider override", "src/parity/features.ts", "mixed credential stores require a provider override")],
  },
  "check.provider-override.served-model.own-login": {
    means: "check reports the served model on the harness's own login as well as on a provider override.",
    gaps: RUN_NARROW["run.served-model-evidence.own-login"].gaps,
  },
  "check.provider-override.served-model.restricted-network": {
    means: "The served-model check works with --sandbox-no-net and --sandbox-trust untrusted.",
    gaps: [gap(["copilot"], "Copilot's model responses are observed through a loopback endpoint that a network-denied sandbox cannot reach: the run is accepted and served_model is null.",
      "served_model: null", "src/adapters/copilot.ts", "such a run is not observed, and its envelope is built from the wire and the usage file with served_model null")],
  },
  "check.provider-override.served-model.always-named": {
    means: "The served-model check names a model for every login setup.",
    gaps: [gap(["opencode"], "With several logins in OpenCode's store and no model named, the run has no meter and served_model stays null.",
      "served_model: null", "src/parity/reasons-default-route.ts", "with several logins and no model")],
  },
  "run.served-model-evidence.restricted-network": {
    means: "served_model is reported with --sandbox-no-net and --sandbox-trust untrusted.",
    gaps: [gap(["copilot"], "Copilot's model responses are observed through a loopback endpoint that a network-denied sandbox cannot reach: the run is accepted and served_model is null.",
      "served_model: null", "src/adapters/copilot.ts", "such a run is not observed, and its envelope is built from the wire and the usage file with served_model null")],
  },
  "run.served-model-evidence.always-named": {
    means: "served_model names a model for every login setup and every reply.",
    gaps: [
      gap(["opencode"], "With several logins in OpenCode's store and no model named, the run has no meter and served_model stays null.",
        "served_model: null", "src/parity/reasons-default-route.ts", "with several logins and no model"),
      gap(["cursor"], "Cursor's stream names no model; codemux reads it from the chat record after the run, which can leave out the tier or hold no model name.",
        "served_model: null", "src/parity/reasons-run-carriers.ts", "Cursor's stream names no model id"),
    ],
  },
  "session.usage.all-token-fields": {
    means: "A session turn reports input, cached, output and total tokens.",
    gaps: [gap(["aider"], "Aider's analytics report output tokens; input, cache and total stay null.",
      "input_tokens: null", session, "Input, cache, and total tokens remain null")],
  },
  "session.usage.cost": {
    means: "A session turn reports its dollar cost.",
    gaps: [NO_DOLLAR_COST],
  },
  "session.usage.every-turn": {
    means: "Every turn reports its usage, resumed turns included.",
    gaps: [gap(["openhands"], "Usage is the difference between two reads of the conversation's saved state; a resumed turn whose earlier state cannot be read reports nothing.",
      "usage: null", "src/parity/reasons-session-w2.ts", "a resumed turn whose earlier state cannot be read reports nothing")],
  },
  "session.rebind-cwd.shown-live-on-own-login": {
    means: "--rebind-cwd was shown live on the harness's own login.",
    gaps: [gap(["pi", "qwen"], "The live proof ran through a provider override (for Qwen, a loopback stand-in); the harness's own login was not shown live.",
      "no live proof on the harness's own login", "src/parity/reasons-rebind.ts", "through the provider override on a loopback stand-in")],
  },
  "session.rebind-cwd.keeps-usage": {
    means: "After --rebind-cwd every resumed turn still reports usage.",
    gaps: [gap(["cline"], "The moving resume reads usage from the creation directory's history row; later resumes report unknown usage.",
      "usage: unknown", "src/parity/reasons-rebind.ts", "later resumes report unknown usage")],
  },
};
