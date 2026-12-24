// `--sandbox-provider-net`: a sandbox without network whose one way out
// is a filtering proxy that reaches the harness's model provider and
// nothing else.
//
// The pieces: scode 0.7.0 runs the sandbox with the network off and one
// loopback port open (`--net-proxy-port`; on Linux relayed to a Unix
// socket, `--net-proxy-socket`). The proxy (src/provider-net-proxy.ts)
// runs in this process, outside the sandbox, and forwards a connection
// only to an allowlisted target. The child is pointed at the port by the
// proxy environment variables. There is no name resolution inside the
// sandbox: every client asks the proxy by host name.
//
// What it does not do: the agent's own commands inherit the same
// variables and can reach the same provider hosts. A host on the list is
// reachable for every use of it.
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN_HOSTS, refreshGuardEnabled } from "./claude-refresh-guard.js";
import { compareVersions } from "./harness-compatibility.js";
import { providerNetEnvironment } from "./provider-net-env.js";
import {
  startProviderNetProxy,
  targetKey,
  targetOfUrl,
  type ProviderNetProxy,
  type ProviderNetTarget,
} from "./provider-net-proxy.js";
import { effectiveLoginStoreGrant } from "./sandbox-login-policy.js";
import type { SandboxOptions } from "./sandbox.js";
import type { AgentId } from "./types.js";
import { UsageRefusalError } from "./validation.js";

export const PROVIDER_NET_SCODE_MINIMUM_VERSION = "0.7.0";

/** The hosts each harness must reach on its own login, port 443. Null: the
 * mode needs a provider override for this harness, whose endpoint is then
 * the list (see PROVIDER_NET_OVERRIDE_REASON). The lists come from each
 * harness's own code (2026-12-05); docs/autonomy-and-sandboxing.md says
 * which were run live. */
export const PROVIDER_NET_HOSTS: Readonly<Record<AgentId, readonly string[] | null>> = {
  // api.anthropic.com serves the model and platform.claude.com the OAuth
  // token refresh.
  claude: ["api.anthropic.com", "platform.claude.com"],
  zai: ["api.z.ai"],
  codex: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
  cursor: ["api2.cursor.sh", "api2direct.cursor.sh"],
  droid: ["api.factory.ai", "api.workos.com"],
  qwen: ["dashscope.aliyuncs.com", "coding.dashscope.aliyuncs.com", "chat.qwen.ai"],
  kimi: ["api.kimi.com", "auth.kimi.com"],
  agy: null,
  gemini: null,
  copilot: null,
  opencode: null,
  pi: null,
  goose: null,
  aider: null,
  openhands: null,
  cline: null,
};

const SEVERAL_PROVIDERS = "serves several providers and codemux cannot tell which host this run will use";
const GOOGLE_FRONT_END =
  "reaches its provider through googleapis.com hosts, which share Google's front end with other Google services: " +
  "that front end serves another service for a foreign Host header inside TLS, which the proxy cannot read (shown on " +
  "2026-12-06: www.google.com answered through oauth2.googleapis.com), so the proxy cannot keep the run to the provider";

/** Why a harness has no list of its own. With a provider override the mode
 * works for each of them: the list is then the override's endpoint. */
export const PROVIDER_NET_OVERRIDE_REASON: Readonly<Partial<Record<AgentId, string>>> = {
  agy: GOOGLE_FRONT_END,
  gemini: GOOGLE_FRONT_END,
  copilot: "reaches its provider through api.github.com, which also serves the content of public repositories: " +
    "a run kept to that host can still read them",
  opencode: SEVERAL_PROVIDERS, pi: SEVERAL_PROVIDERS, goose: SEVERAL_PROVIDERS,
  aider: SEVERAL_PROVIDERS, openhands: SEVERAL_PROVIDERS, cline: SEVERAL_PROVIDERS,
};

/** The targets one launch may reach: a provider override's endpoint when
 * the adapter resolved one (it replaces the harness's own provider), else
 * the harness's own hosts. */
export function providerNetTargets(agent: AgentId, overrideBaseUrl: string | readonly string[] | undefined): ProviderNetTarget[] {
  if (overrideBaseUrl !== undefined) {
    // Several: the endpoints of a run whose own configuration sends its models to more than one (src/own-route.ts).
    const targets = (typeof overrideBaseUrl === "string" ? [overrideBaseUrl] : overrideBaseUrl).map(targetOfUrl);
    if (targets.length === 0 || targets.includes(null)) {
      throw new UsageRefusalError("--sandbox-provider-net cannot read a host from the provider override's base URL");
    }
    // The scheme is part of the key, as in the proxy's allow list: an http:// and an https:// endpoint
    // on one host and port are two permissions, and dropping one refuses its requests (review 27).
    const seen = new Set<string>();
    const key = (target: ProviderNetTarget): string => `${target.plain === true ? "http" : "https"} ${target.host}:${target.port}`;
    return (targets as ProviderNetTarget[]).filter((target) => !seen.has(key(target)) && seen.add(key(target)));
  }
  const hosts = PROVIDER_NET_HOSTS[agent];
  if (hosts === null) {
    const reason = `${agent} ${PROVIDER_NET_OVERRIDE_REASON[agent] ?? SEVERAL_PROVIDERS}`;
    throw new UsageRefusalError(`--sandbox-provider-net needs a provider override for ${agent}: ${reason}`);
  }
  return hosts.map((host) => ({ host, port: 443 }));
}

/** Resolve the targets of a `providerNet` request onto the sandbox
 * options, at the point where the adapter's provider override is known.
 * The child's environment cannot answer this later: it is sanitized, and
 * the override reaches the harness under the harness's own names. */
export function withProviderNetTargets<T extends SandboxOptions | undefined>(
  sandboxOptions: T,
  overrideBaseUrl: string | readonly string[] | undefined,
  headless: { platform?: NodeJS.Platform; environment?: NodeJS.ProcessEnv } | false = false
): T {
  if (sandboxOptions?.providerNet !== true || sandboxOptions.agentId === undefined) return sandboxOptions;
  let targets = providerNetTargets(sandboxOptions.agentId, overrideBaseUrl);
  // A headless Claude launch with the login-store grant never refreshes
  // the shared login (src/claude-refresh-guard.ts): the token hosts leave
  // its list. With a token or key in the environment no refresh happens,
  // so the hosts are not needed then either.
  if (headless !== false && overrideBaseUrl === undefined && sandboxOptions.agentId === "claude" &&
      (headless.platform ?? process.platform) === "darwin" &&
      effectiveLoginStoreGrant({ sandboxed: true, loginStore: sandboxOptions.loginStore,
        noLoginStore: sandboxOptions.noLoginStore, trust: sandboxOptions.trust }) &&
      refreshGuardEnabled(headless.environment ?? process.env)) {
    targets = targets.filter((target) => !CLAUDE_TOKEN_HOSTS.includes(target.host));
  }
  return { ...sandboxOptions, providerNetTargets: targets };
}

const proxies = new Map<string, Promise<ProviderNetProxy>>();
const settled: ProviderNetProxy[] = [];
const socketDirs: string[] = [];
let exitRegistered = false;

/** One proxy per target set for the life of this process: a session
 * spawns several children, and each must find the same port. */
function proxyFor(targets: readonly ProviderNetTarget[], platform: NodeJS.Platform): Promise<ProviderNetProxy> {
  const key = targets.map((target) => `${target.plain === true ? "http" : "https"} ${targetKey(target)}`).sort().join(",");
  let proxy = proxies.get(key);
  if (proxy === undefined) {
    if (!exitRegistered) {
      exitRegistered = true;
      process.on("exit", atExit);
      warnUpstreamProxy();
    }
    if (platform === "linux") {
      // A private directory of this user. XDG_RUNTIME_DIR when it is set:
      // scode does not bind it into a sandbox whose network is off, so
      // another network-less sandbox of the same user cannot reach the
      // socket there. The temporary directory otherwise. scode binds the
      // socket read-only into this run's sandbox and checks its owner.
      const runtime = process.env.XDG_RUNTIME_DIR;
      const dir = mkdtempSync(join(runtime !== undefined && runtime.startsWith("/") && existsSync(runtime) ? runtime : tmpdir(), "codemux-pn-"));
      chmodSync(dir, 0o700);
      socketDirs.push(dir);
      // Inside the sandbox's own network namespace; nothing else listens there.
      const relayPort = 20_000 + Math.floor(Math.random() * 40_000);
      proxy = startProviderNetProxy(targets, { socketPath: join(dir, "p.sock"), relayPort });
    } else {
      proxy = startProviderNetProxy(targets, { port: 0 });
    }
    proxies.set(key, proxy);
    // A start that failed is not kept: the next launch tries again.
    proxy.catch(() => { if (proxies.get(key) === proxy) proxies.delete(key); });
  }
  return proxy;
}

/** The proxy dials its targets directly. An upstream proxy named in this
 * process's environment is not used; say so once, since such a network
 * may then refuse the direct connection. */
function warnUpstreamProxy(environment: NodeJS.ProcessEnv = process.env): void {
  const name = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
    .find((candidate) => (environment[candidate] ?? "") !== "");
  if (name !== undefined) {
    process.stderr.write(`codemux: --sandbox-provider-net connects to the provider hosts directly; the proxy in ${name} is not used\n`);
  }
}

/** At the end of the process: remove the Linux socket directories, and
 * print one line when the proxy refused anything, so the caller learns
 * that something inside the sandbox asked for a host outside the list,
 * and which. */
function atExit(): void {
  for (const dir of socketDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: the directory is private and holds one socket.
    }
  }
  const count = settled.reduce((sum, proxy) => sum + proxy.refusedCount(), 0);
  if (count === 0) return;
  const names = [...new Set(settled.flatMap((proxy) => proxy.refused()))];
  const more = settled.some((proxy) => proxy.refusedOverflow()) ? " and more" : "";
  process.stderr.write(
    `codemux: --sandbox-provider-net refused ${count} connection(s) outside the provider list: ${names.join(", ")}${more}\n`
  );
}

/** Resolve a `providerNet` request on the sandbox options into a running
 * proxy (`netProxy`), before the scode command and the child environment
 * are built. Options without the request come back unchanged. */
export async function attachProviderNet(
  sandboxOptions: SandboxOptions | undefined,
  scodeVersion: string | null | undefined,
  platform: NodeJS.Platform = process.platform
): Promise<SandboxOptions | undefined> {
  if (sandboxOptions?.providerNet !== true || sandboxOptions.netProxy !== undefined) return sandboxOptions;
  const targets = assertProviderNetLaunchable(sandboxOptions, scodeVersion, platform);
  const proxy = await proxyFor(targets, platform);
  if (!settled.includes(proxy)) settled.push(proxy);
  return {
    ...previewProviderNet(sandboxOptions),
    noNet: true,
    netProxy: { port: proxy.port, ...(proxy.socketPath === undefined ? {} : { socketPath: proxy.socketPath }) },
  };
}

/** The refusals a real launch and its preview share: platform, targets,
 * and the scode that has `--net-proxy-port`. */
function assertProviderNetLaunchable(
  sandboxOptions: SandboxOptions,
  scodeVersion: string | null | undefined,
  platform: NodeJS.Platform
): readonly ProviderNetTarget[] {
  if (platform !== "darwin" && platform !== "linux") {
    throw new UsageRefusalError("--sandbox-provider-net is available on macOS and Linux only");
  }
  const targets = sandboxOptions.providerNetTargets;
  if (targets === undefined || targets.length === 0) {
    throw new UsageRefusalError("--sandbox-provider-net has no provider targets for this launch");
  }
  let supported = false;
  try {
    supported = typeof scodeVersion === "string" && compareVersions(scodeVersion, PROVIDER_NET_SCODE_MINIMUM_VERSION) >= 0;
  } catch {
    supported = false;
  }
  if (!supported) {
    throw new UsageRefusalError(
      `--sandbox-provider-net requires scode ${PROVIDER_NET_SCODE_MINIMUM_VERSION} or newer` +
        (typeof scodeVersion === "string" ? `; the installed scode is ${scodeVersion}` : "")
    );
  }
  return targets;
}

/** The part of a `providerNet` launch that needs no running proxy, which
 * is all a preview (`--print-sandbox`) gets: the same refusals, and under
 * a scrub the proxy variables, which are the run's only route to its
 * provider, so they ride scode's --keep-env, and a scode without it
 * refuses. Without a version (the attach path, which checked already) the
 * refusals are skipped. */
export function previewProviderNet<T extends SandboxOptions | undefined>(
  sandboxOptions: T,
  scodeVersion?: string | null,
  platform: NodeJS.Platform = process.platform
): T {
  if (sandboxOptions?.providerNet !== true) return sandboxOptions;
  if (scodeVersion !== undefined) assertProviderNetLaunchable(sandboxOptions, scodeVersion, platform);
  const scrubbing = sandboxOptions.scrubEnv === true || sandboxOptions.trust === "untrusted";
  if (!scrubbing) return sandboxOptions;
  const names = Object.keys(providerNetEnvironment(0));
  return { ...sandboxOptions, keepEnv: [...new Set([...(sandboxOptions.keepEnv ?? []), ...names])], keepEnvRequired: true };
}
