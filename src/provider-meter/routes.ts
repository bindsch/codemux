/**
 * Several endpoints behind one meter. A run whose models go to different
 * endpoints (an Aider weak model of another provider, an OpenHands
 * condenser on another endpoint) gives the harness one loopback URL, and
 * the meter picks the endpoint of each request:
 *
 * - by the request's path, which the client library builds from the
 *   model's provider (`/v1/messages`, `/chat/completions`,
 *   `/models/<model>:generateContent`);
 * - then, when two models share a path, by the model the request names.
 *
 * One meter means one spend counter, one stop and one set of
 * reservations for the whole run. A request that matches no route is
 * not forwarded: the meter cannot know whose it is.
 */
import type { MeterRefusal } from "./admission.js";
import { requestedModel } from "./policy.js";

/** The base URL a routed meter is built on: it has no path, and no request is sent to it. */
export const ROUTED_BASE = "http://codemux-routed.invalid";

export interface MeterRoute {
  /** The endpoint's base URL, without a trailing slash. */
  upstream: string;
  /** What the client adds to a base URL for this model's requests, without a query. */
  path: string;
  /** The model name as the request states it; null when the path alone names it. */
  model: string | null;
}

/** Gemini's context-cache management calls (list, create, read, update, delete): they generate
 * nothing. The cached tokens are counted on the generation calls that use them. */
export const CACHE_CONTROL_PATHS = /\/cachedContents(?:\/[^/]+)?\/?$/;

const trimmed = (path: string): string => path.split("?")[0]!.replace(/\/+$/, "");

/** The policy's `route` for these routes. A Gemini path names the model and the method;
 * a streamed request differs from the recorded one in the method alone. */
export function routeRequests(routes: readonly MeterRoute[]): (pathname: string, body: Record<string, unknown> | null) => string | null {
  const method = (path: string): string => path.replace(/:[A-Za-z]+$/, "");
  return (pathname, body) => {
    const asked = trimmed(pathname);
    const onPath = routes.filter((route) => trimmed(route.path) === asked || (route.path.includes(":") && method(trimmed(route.path)) === method(asked)));
    const upstreams = new Set(onPath.map((route) => route.upstream));
    if (upstreams.size === 0 && CACHE_CONTROL_PATHS.test(asked)) {
      // A cache call belongs to the run's Gemini endpoint, when it has exactly one.
      const gemini = new Set(routes.filter((route) => /:(?:generateContent|streamGenerateContent)$/.test(trimmed(route.path))).map((route) => route.upstream));
      return gemini.size === 1 ? [...gemini][0]! : null;
    }
    if (upstreams.size <= 1) return onPath[0]?.upstream ?? null;
    const model = body === null ? null : requestedModel(pathname, body);
    const named = new Set(onPath.filter((route) => route.model !== null && route.model === model).map((route) => route.upstream));
    return named.size === 1 ? [...named][0]! : null;
  };
}

export function unroutedRefusal(pathname: string): MeterRefusal {
  return { status: 403, code: "codemux_path_outside_endpoint",
    message: `codemux provider meter: ${pathname} matches no endpoint of this run, or more than one; this run's models go to different endpoints, and the meter forwards only the model requests it can assign to one` };
}
