/**
 * The meter routes of an adapter: the part of BaseAdapter (base.ts) that
 * says whether a launch is a metered one, where the harness's own login
 * sends its requests, and what points the harness at the launch's
 * default-route meter (src/own-route.ts, src/provider-meter/launch.ts).
 * Split from base.ts for its size; BaseAdapter extends this class and
 * adapters override these methods there as before.
 */
import { ownRoute, ownRouteDelivery, type OwnRouteDelivery } from "../own-route.js";
import { defaultMeterUrl } from "../provider-meter/route.js";
import type { AgentId, RunRequest } from "../types.js";

export abstract class AdapterRoutes {
  abstract readonly id: AgentId;
  /** The environment view the adapter reads operator opt-ins and provider overrides from (base.ts). */
  constructor(protected readonly environment: NodeJS.ProcessEnv = process.env) {}

  /** True on an adapter whose launch has codemux's provider meter in front
   * of its endpoint, which carries the token caps and the spend limit a
   * harness has no carrier for. A `run` or `check` with a provider
   * override always has one (src/provider-meter/launch.ts). A session and
   * a TUI launch have one only when they set a limit the meter carries
   * (src/session/session-meter.ts, src/tui-meter.ts); without one their
   * adapters keep refusing both. */
  meteredCommand = false;
  /** True on the adapter of a `session` or `tui` launch, whose harness can
   * authenticate differently from a headless run (codex-policy.ts). */
  interactiveCommand = false;
  /** On a `--harness-home` session, the environment in which the harness reads
   * its own configuration (callerHarnessHomeConfigEnvironment): the route its
   * requests take is decided by the files of that home, not the operator's. */
  callerHomeEnvironment: NodeJS.ProcessEnv | undefined = undefined;
  /** Arguments a TUI launch's spend-limit carrier adds after the TUI command (src/tui-budget.ts). */
  tuiExtraArgs: readonly string[] = [];
  /** The environment object this adapter reads its override from: the key of its run's meter route. */
  meterRouteKey(): object { return this.environment; }
  /** The endpoint this harness's own login uses, when a setting can put codemux's
   * meter in front of it (provider-meter/launch.ts); null without such a carrier. */
  defaultRouteUpstream(request?: RunRequest): string | null {
    const route = ownRoute(this.id, request, this.callerHomeEnvironment ?? this.environment);
    return route !== null && "upstream" in route ? route.upstream : null;
  }
  defaultRouteRefusal(request?: RunRequest): string | null {
    const route = ownRoute(this.id, request, this.callerHomeEnvironment ?? this.environment);
    return route !== null && "unknown" in route ? route.unknown : null;
  }
  /** The endpoint, or endpoints, this run's own configuration names (src/own-route.ts); null when not known. */
  ownEndpoint(request?: RunRequest): string | string[] | null {
    const route = ownRoute(this.id, request, this.callerHomeEnvironment ?? this.environment);
    return route !== null && "upstream" in route ? route.routes?.map((entry) => entry.upstream) ?? route.upstream : null;
  }
  /** The loopback URL of this launch's default-route meter, when it has one. */
  ownRouteLocal(): string | undefined { return defaultMeterUrl(this.meterRouteKey(), this.id); }
  /** What points the harness at that meter (src/own-route.ts); `provided` is what the adapter sets itself. */
  protected ownRouteDelivery(provided: Record<string, string>, passed?: readonly string[]): OwnRouteDelivery | null {
    const local = this.ownRouteLocal();
    return local === undefined ? null : ownRouteDelivery(this.id, local, Object.keys(provided), this.environment, passed);
  }
  ownRouteEnv(provided: Record<string, string> = {}, passed?: readonly string[]): Record<string, string> { return this.ownRouteDelivery(provided, passed)?.env ?? {}; }
  /** The launch arguments that point the harness's own login at this launch's default-route meter; none without one. */
  defaultRouteFlags(_request: RunRequest): string[] { return []; }
  /** The config layer that does the same for a harness that takes configuration, not arguments (OpenCode). */
  defaultRouteConfig(_model?: string): Record<string, unknown> | undefined { return undefined; }
  forMeteredCommand(): this { this.meteredCommand = true; return this; }
}
