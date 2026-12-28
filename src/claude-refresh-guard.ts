/**
 * The Claude refresh guard: a headless launch that shares the operator's
 * Claude login never refreshes it.
 *
 * Claude Code's OAuth refresh replaces the login's one refresh token. The
 * provider revokes the whole login when a superseded refresh token is
 * sent again, and Claude Code then clears the stored login. A superseded
 * token is sent again when a process was stopped between the provider's
 * answer and the write of the new token, or when two processes refresh at
 * once. Headless launches are the processes that get stopped by a timeout
 * and that run many at a time.
 *
 * So a `run`, `check`, or `session` launch that shares the login reaches
 * the network through a loopback proxy of this process, which forwards
 * everything except connections to the hosts of the OAuth token endpoint.
 * Such a launch can use the stored access token and can never send the
 * refresh token. When the access token has expired, the launch fails to
 * authenticate; an interactive Claude Code refreshes the login, and so
 * does `claude auth login`. Nothing of the login is read here.
 *
 * `CODEMUX_CLAUDE_SHARED_LOGIN_REFRESH=allow` turns the guard off.
 */
import { startRefreshGuardProxy, type RefreshGuardProxy, type RefreshGuardUpstream } from "./claude-refresh-guard-proxy.js";
import { UsageRefusalError } from "./validation.js";

export const SHARED_LOGIN_REFRESH_ENV = "CODEMUX_CLAUDE_SHARED_LOGIN_REFRESH";

/** The hosts of Claude Code's OAuth token endpoint: the current one and
 * the one earlier releases used. The model API is on another host. */
export const CLAUDE_TOKEN_HOSTS: readonly string[] = ["platform.claude.com", "console.anthropic.com"];

const PROXY_NAMES = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] as const;
const LOOPBACK_EXEMPTIONS = ["localhost", "127.0.0.1", "::1"];

/** Whether the guard is on: yes unless the variable says `allow`. Read
 * from codemux's own environment, never the child's. */
export function refreshGuardEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  const raw = environment[SHARED_LOGIN_REFRESH_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "block") return true;
  if (raw === "allow") return false;
  throw new UsageRefusalError(`${SHARED_LOGIN_REFRESH_ENV} must be block or allow`);
}

/** The proxy the child's environment already names, which the guard then
 * forwards through. `unsupported` when it is not a plain `http://` proxy:
 * the guard cannot forward through it. */
export function upstreamProxyOf(environment: NodeJS.ProcessEnv): RefreshGuardUpstream | null | "unsupported" {
  const name = PROXY_NAMES.find((candidate) => (environment[candidate] ?? "").trim() !== "");
  if (name === undefined) return null;
  let url: URL;
  try {
    url = new URL(environment[name]!.trim());
  } catch {
    return "unsupported";
  }
  if (url.protocol !== "http:" || url.hostname === "") return "unsupported";
  const port = url.port === "" ? 80 : Number(url.port);
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (url.username === "" && url.password === "") return { host, port };
  return { host, port, userinfo: url.password === "" ? url.username : `${url.username}:${url.password}` };
}

/** Whether one NO_PROXY entry would send a token host around the proxy. */
function exemptsTokenHost(entry: string): boolean {
  const name = entry.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\*?\./, "");
  if (name === "") return false;
  if (name === "*") return true;
  return CLAUDE_TOKEN_HOSTS.some((host) => host === name || host.endsWith(`.${name}`));
}

/** The NO_PROXY entries the guard takes out of the child's list: those
 * that cover a token host. Lower case, without port or leading dot. */
export function withheldNoProxyEntries(environment: NodeJS.ProcessEnv): string[] {
  const names = (environment.NO_PROXY ?? environment.no_proxy ?? "").split(",").filter(exemptsTokenHost)
    .map((entry) => entry.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\*?\./, ""));
  return [...new Set(names)].sort();
}

/** Whether the withheld entries cover `host`: the guard then dials it
 * directly, not through the upstream proxy, as the child's NO_PROXY did. */
export function coveredByNoProxy(entries: readonly string[], host: string): boolean {
  const name = host.toLowerCase();
  return entries.some((entry) => entry === "*" || name === entry || name.endsWith(`.${entry}`));
}

/** The variables that point the child at the guard. The child's own
 * NO_PROXY entries stay, except one that covers a token host: the child
 * must reach the guard for those hosts, and the guard then dials them
 * directly (`withheldNoProxyEntries`). Loopback is exempt, so the child's
 * local servers are reached directly. */
export function refreshGuardEnvironment(port: number, environment: NodeJS.ProcessEnv, userinfo?: string): Record<string, string> {
  // The upstream proxy's credentials stay in the child's own proxy URL, so
  // the child sends them as it did before; the guard holds none.
  const url = `http://${userinfo === undefined ? "" : `${userinfo}@`}127.0.0.1:${port}`;
  const kept = (environment.NO_PROXY ?? environment.no_proxy ?? "").split(",")
    .map((entry) => entry.trim()).filter((entry) => entry !== "" && !exemptsTokenHost(entry));
  const exempt = [...new Set([...LOOPBACK_EXEMPTIONS, ...kept])].join(",");
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    ALL_PROXY: url, all_proxy: url, NO_PROXY: exempt, no_proxy: exempt,
  };
}

export interface RefreshGuard {
  /** The variables to lay over the child's environment. */
  env: Record<string, string>;
}

const proxies = new Map<string, Promise<RefreshGuardProxy>>();
const started: RefreshGuardProxy[] = [];
let exitRegistered = false;

/** The line printed at the end of the process when a refresh was refused. */
export function refreshRefusalLine(count: number): string {
  return `codemux: Claude tried to refresh the shared login ${count} time(s) and codemux did not let it: a headless launch ` +
    "that shares the Claude login never refreshes it. If the launch failed to authenticate, the stored access token has " +
    "expired: use Claude Code interactively once, or set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`); see docs/authentication.md";
}

/** Writes that line to stderr when any guard of this process refused a refresh. Runs at exit. */
export function reportRefusedRefreshes(): void {
  const count = started.reduce((sum, proxy) => sum + proxy.refusedCount(), 0);
  if (count > 0) process.stderr.write(`${refreshRefusalLine(count)}\n`);
}

/** The guard for one launch that shares the login, or null when the guard
 * is off, cannot forward through the child's proxy, or cannot start its
 * proxy (one warning). One proxy per upstream serves every launch of this
 * process; a proxy that failed to start is tried again by the next launch.
 * `deps.start` exists for tests of that failure. */
export async function attachRefreshGuard(
  childEnvironment: NodeJS.ProcessEnv,
  deps: { environment?: NodeJS.ProcessEnv; warn?: (line: string) => void; start?: typeof startRefreshGuardProxy } = {}
): Promise<RefreshGuard | null> {
  if (!refreshGuardEnabled(deps.environment ?? process.env)) return null;
  const warn = deps.warn ?? ((line: string) => console.error(line));
  const upstream = upstreamProxyOf(childEnvironment);
  if (upstream === "unsupported") {
    warn("codemux: the Claude refresh guard is not applied to this launch: it forwards only through an http:// proxy, " +
      "and the proxy in this environment is another kind");
    return null;
  }
  const withheld = upstream === null ? [] : withheldNoProxyEntries(childEnvironment);
  const key = upstream === null ? "" : `${upstream.host}:${upstream.port} ${withheld.join(",")}`;
  let proxy = proxies.get(key);
  if (proxy === undefined) {
    proxy = (deps.start ?? startRefreshGuardProxy)(CLAUDE_TOKEN_HOSTS, upstream === null || withheld.length === 0 ? upstream
      : { ...upstream, direct: (host) => coveredByNoProxy(withheld, host) });
    proxies.set(key, proxy);
    proxy.catch(() => { if (proxies.get(key) === proxy) proxies.delete(key); });
  }
  let running: RefreshGuardProxy;
  try {
    running = await proxy;
  } catch (error) {
    warn(`codemux: the Claude refresh guard is not applied to this launch: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  if (!started.includes(running)) started.push(running);
  if (!exitRegistered) {
    exitRegistered = true;
    process.on("exit", reportRefusedRefreshes);
  }
  return { env: refreshGuardEnvironment(running.port, childEnvironment, upstream?.userinfo) };
}
