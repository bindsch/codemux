/**
 * `--sandbox-provider-net` (src/provider-net.ts): the provider hosts of
 * each harness (claude, zai, codex and the rest), the scode gate, the
 * scode arguments and child environment, the flag's refusals, and the
 * session record with its resume rule.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { parseSandboxPolicyOverrides } from "../src/cli-runtime/options.js";
import {
  attachProviderNet,
  previewProviderNet,
  PROVIDER_NET_HOSTS,
  PROVIDER_NET_OVERRIDE_REASON,
  PROVIDER_NET_SCODE_MINIMUM_VERSION,
  providerNetTargets,
  withProviderNetTargets,
} from "../src/provider-net.js";
import { PROVIDER_NET_SESSION, providerNetEnvironment } from "../src/provider-net-env.js";
import { buildSandboxEnv, buildScodeCommand, sandboxRestrictsNetwork, type SandboxOptions } from "../src/sandbox.js";
import { resolveSandboxOptionsForAgent } from "../src/sandbox-policy.js";
import { lookupForResume, readRegistry, recordSessionStart } from "../src/session/registry.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";
import { craftEntry, makeRoot, newRecord, probe, registryIn, seedRegistry } from "./helpers/session-registry.js";

afterEach(() => { PROVIDER_NET_SESSION.on = false; });

describe("provider targets", () => {
  test("every agent is declared: a host list, or null for the multi-provider harnesses", () => {
    expect(Object.keys(PROVIDER_NET_HOSTS).sort()).toEqual([...AGENT_IDS].sort());
    const needOverride = AGENT_IDS.filter((agent) => PROVIDER_NET_HOSTS[agent] === null).sort();
    expect(needOverride).toEqual(["agy", "aider", "cline", "copilot", "gemini", "goose", "opencode", "openhands", "pi"]);
    // Every harness without a list says why, and no other harness does.
    expect(Object.keys(PROVIDER_NET_OVERRIDE_REASON).sort()).toEqual(needOverride);
    // No list names a host behind Google's shared front end or GitHub's API.
    for (const hosts of Object.values(PROVIDER_NET_HOSTS)) {
      for (const host of hosts ?? []) expect(host).not.toMatch(/(^|\.)(googleapis\.com|google\.com|github\.com)$/);
    }
    for (const agent of AGENT_IDS) {
      for (const host of PROVIDER_NET_HOSTS[agent] ?? []) expect(host, agent).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
    }
  });

  test("claude, zai and codex reach their own provider on 443 and nothing else", () => {
    expect(providerNetTargets("claude", undefined)).toEqual([
      { host: "api.anthropic.com", port: 443 }, { host: "platform.claude.com", port: 443 }]);
    expect(providerNetTargets("zai", undefined)).toEqual([{ host: "api.z.ai", port: 443 }]);
    expect(providerNetTargets("codex", undefined).map((target) => target.host)).toEqual(["chatgpt.com", "auth.openai.com", "api.openai.com"]);
  });

  test("a provider override replaces the harness's own hosts with its endpoint", () => {
    expect(providerNetTargets("codex", "http://127.0.0.1:8011/v1")).toEqual([{ host: "127.0.0.1", port: 8011, plain: true }]);
    expect(providerNetTargets("opencode", "https://llm.example.org/v1")).toEqual([{ host: "llm.example.org", port: 443 }]);
  });

  test("the targets are resolved onto the options from the adapter's override, not from the child's environment", () => {
    const plain: SandboxOptions = { agentId: "claude", trust: "standard" };
    expect(withProviderNetTargets(plain, "http://127.0.0.1:8011/v1")).toBe(plain);
    expect(withProviderNetTargets(undefined, undefined)).toBeUndefined();
    const request: SandboxOptions = { ...plain, providerNet: true };
    expect(withProviderNetTargets(request, undefined).providerNetTargets).toEqual(providerNetTargets("claude", undefined));
    // An override replaces the harness's own hosts.
    expect(withProviderNetTargets(request, "http://127.0.0.1:8011/v1").providerNetTargets).toEqual([{ host: "127.0.0.1", port: 8011, plain: true }]);
    expect(() => withProviderNetTargets({ ...request, agentId: "pi" }, undefined)).toThrow("needs a provider override for pi");
    expect(withProviderNetTargets({ ...request, agentId: "pi" }, "https://llm.example.org/v1").providerNetTargets)
      .toEqual([{ host: "llm.example.org", port: 443 }]);
    expect(() => withProviderNetTargets(request, "ftp://x/")).toThrow("cannot read a host from the provider override's base URL");
  });

  test.each(["agy", "aider", "cline", "copilot", "gemini", "goose", "opencode", "openhands", "pi"] as AgentId[])(
    "%s without an override is refused with its reason, and works with one", (agent) => {
      expect(() => providerNetTargets(agent, undefined)).toThrow(UsageRefusalError);
      expect(() => providerNetTargets(agent, undefined)).toThrow(agent === "agy"
        ? `--sandbox-provider-net is not available for agy: agy ${PROVIDER_NET_OVERRIDE_REASON.agy}, and agy takes no provider override`
        : `--sandbox-provider-net needs a provider override for ${agent}: ${agent} ${PROVIDER_NET_OVERRIDE_REASON[agent]}`);
      expect(providerNetTargets(agent, "https://llm.example.org/v1")).toEqual([{ host: "llm.example.org", port: 443 }]);
    });

  test("gemini and agy are refused for Google's shared front end, copilot for GitHub's API", () => {
    expect(PROVIDER_NET_OVERRIDE_REASON.gemini).toContain("share Google's front end");
    expect(PROVIDER_NET_OVERRIDE_REASON.agy).toBe(PROVIDER_NET_OVERRIDE_REASON.gemini!);
    expect(PROVIDER_NET_OVERRIDE_REASON.copilot).toContain("public repositories");
  });
});

describe("the flag", () => {
  const base = { sandbox: true };
  test("sets the mode, and the mode is a network-off sandbox for every reader", () => {
    const overrides = parseSandboxPolicyOverrides({ ...base, sandboxProviderNet: true });
    expect(overrides?.providerNet).toBe(true);
    const options = resolveSandboxOptionsForAgent("claude", "low", overrides);
    expect(options.providerNet).toBe(true);
    expect(options.noNet).toBe(true);
    expect(sandboxRestrictsNetwork(options)).toBe(true);
    expect(parseSandboxPolicyOverrides(base)?.providerNet).toBeUndefined();
  });

  test("is refused without a sandbox and together with --sandbox-no-net", () => {
    expect(() => parseSandboxPolicyOverrides({ sandbox: false, sandboxProviderNet: true }))
      .toThrow("--sandbox-provider-net requires --sandbox");
    expect(() => parseSandboxPolicyOverrides({ ...base, sandboxProviderNet: true, sandboxNoNet: true }))
      .toThrow("--sandbox-provider-net and --sandbox-no-net cannot be combined");
  });
});

describe("attaching the proxy", () => {
  const request = { agentId: "zai" as const, trust: "standard" as const, providerNet: true, noNet: true,
    providerNetTargets: providerNetTargets("zai", undefined) };

  test("options without the request come back unchanged, and no proxy starts", async () => {
    const plain = { agentId: "zai" as const, trust: "standard" as const, noNet: true };
    expect(await attachProviderNet(plain, "0.7.0", "darwin")).toBe(plain);
    expect(await attachProviderNet(undefined, "0.7.0", "darwin")).toBeUndefined();
  });

  test.each([["0.6.11"], ["0.7.0-rc1"], [null], [undefined], ["garbage"]])("scode %p is refused", async (version) => {
    await expect(attachProviderNet(request, version, "darwin"))
      .rejects.toThrow(`--sandbox-provider-net requires scode ${PROVIDER_NET_SCODE_MINIMUM_VERSION} or newer`);
  });

  test("other platforms and a missing agent identity are refused", async () => {
    await expect(attachProviderNet(request, "0.7.0", "win32")).rejects.toThrow("macOS and Linux only");
    await expect(attachProviderNet({ trust: "standard", providerNet: true }, "0.7.0", "darwin")).rejects.toThrow("has no provider targets");
    await expect(attachProviderNet({ ...request, providerNetTargets: [] }, "0.7.0", "darwin")).rejects.toThrow("has no provider targets");
  });

  test("macOS: a loopback port that answers as the proxy; one proxy per target set", async () => {
    const attached = await attachProviderNet(request, "0.7.0", "darwin");
    expect(attached?.netProxy?.port).toBeGreaterThan(1023);
    expect(attached?.netProxy?.socketPath).toBeUndefined();
    expect(attached?.noNet).toBe(true);
    expect(attached?.keepEnv).toBeUndefined();
    const again = await attachProviderNet(request, "0.8.1", "darwin");
    expect(again?.netProxy?.port).toBe(attached!.netProxy!.port);
    const other = await attachProviderNet({ ...request, providerNetTargets: providerNetTargets("claude", undefined) }, "0.7.0", "darwin");
    expect(other?.netProxy?.port).not.toBe(attached!.netProxy!.port);
    const reply = await new Promise<string>((resolve) => {
      const socket = connect(attached!.netProxy!.port, "127.0.0.1");
      let data = "";
      socket.on("connect", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
      socket.on("data", (chunk) => { data += chunk.toString(); });
      socket.on("close", () => resolve(data));
      socket.on("error", () => resolve(data));
    });
    expect(reply).toStartWith("HTTP/1.1 403 Forbidden");
    // An attached request is not attached twice.
    expect(await attachProviderNet(attached, "0.7.0", "darwin")).toBe(attached!);
  });

  test("Linux: a Unix socket in a private directory and a relay port number", async () => {
    const attached = await attachProviderNet({ ...request, providerNetTargets: providerNetTargets("codex", undefined) }, "0.7.0", "linux");
    expect(attached?.netProxy?.socketPath).toMatch(/codemux-pn-[^/]+\/p\.sock$/);
    expect(Buffer.byteLength(attached!.netProxy!.socketPath!)).toBeLessThanOrEqual(107);
    expect(attached!.netProxy!.port).toBeGreaterThanOrEqual(20_000);
    expect(attached!.netProxy!.port).toBeLessThan(60_000);
  });

  test("a preview gets the same --keep-env names without a proxy", () => {
    const scrubbed = previewProviderNet<SandboxOptions>({ ...request, scrubEnv: true, keepEnv: ["ZAI_API_KEY"] });
    expect(scrubbed.keepEnv).toEqual(["ZAI_API_KEY", ...Object.keys(providerNetEnvironment(1))]);
    expect(scrubbed.keepEnvRequired).toBe(true);
    expect(scrubbed.netProxy).toBeUndefined();
    expect(previewProviderNet<SandboxOptions>({ ...request, trust: "untrusted" }).keepEnv).toEqual(Object.keys(providerNetEnvironment(1)));
    expect(previewProviderNet(request)).toBe(request);
    const plain = { agentId: "zai" as const, trust: "standard" as const, scrubEnv: true };
    expect(previewProviderNet(plain)).toBe(plain);
  });

  test("a preview refuses what the launch would refuse: an old scode, another platform, no targets", () => {
    expect(() => previewProviderNet(request, "0.6.11", "darwin")).toThrow("requires scode 0.7.0 or newer; the installed scode is 0.6.11");
    expect(() => previewProviderNet(request, null, "darwin")).toThrow("requires scode 0.7.0 or newer");
    expect(() => previewProviderNet(request, "0.7.0", "win32")).toThrow("macOS and Linux only");
    expect(() => previewProviderNet({ ...request, providerNetTargets: [] }, "0.7.0", "linux")).toThrow("has no provider targets");
    expect(previewProviderNet(request, "0.7.0", "linux")).toBe(request);
    // Options without the mode are never checked.
    expect(previewProviderNet({ agentId: "zai" as const, trust: "standard" as const }, "0.1.0", "win32")).toBeDefined();
  });

  test("under a scrub the proxy variables ride --keep-env and are required", async () => {
    const attached = await attachProviderNet({ ...request, scrubEnv: true, keepEnv: ["ZAI_API_KEY"] }, "0.7.0", "darwin");
    expect(attached?.keepEnv).toEqual(["ZAI_API_KEY", ...Object.keys(providerNetEnvironment(1))]);
    expect(attached?.keepEnvRequired).toBe(true);
  });
});

describe("scode arguments and child environment", () => {
  const build = (options: Parameters<typeof buildScodeCommand>[3]) =>
    buildScodeCommand(["/bin/echo", "x"], "/work", "low", options, "scode", { HOME: "/home/u" });

  test("macOS form: --no-net and the port", () => {
    const argv = build({ agentId: "codex", trust: "standard", providerNet: true, noNet: true, netProxy: { port: 45678 } });
    const at = argv.indexOf("--no-net");
    expect(argv.slice(at, at + 3)).toEqual(["--no-net", "--net-proxy-port", "45678"]);
    expect(argv).not.toContain("--net-proxy-socket");
    expect(argv.filter((arg) => arg === "--no-net")).toHaveLength(1);
  });

  test("Linux form: the socket follows the port", () => {
    const argv = build({ agentId: "codex", trust: "standard", providerNet: true, netProxy: { port: 23456, socketPath: "/tmp/codemux-pn-x/p.sock" } });
    const at = argv.indexOf("--no-net");
    expect(argv.slice(at, at + 5)).toEqual(["--no-net", "--net-proxy-port", "23456", "--net-proxy-socket", "/tmp/codemux-pn-x/p.sock"]);
  });

  test("a preview, which starts no proxy, shows the shape with placeholders scode would refuse", () => {
    const argv = build({ agentId: "codex", trust: "standard", providerNet: true });
    const at = argv.indexOf("--no-net");
    expect(argv.slice(at, at + 3)).toEqual(["--no-net", "--net-proxy-port", "<proxy-port>"]);
    const linux = buildScodeCommand(["/bin/echo", "x"], "/work", "low", { agentId: "codex", trust: "standard", providerNet: true },
      "scode", { HOME: "/home/u" }, false, false, false, "linux");
    expect(linux.slice(linux.indexOf("--no-net"), linux.indexOf("--no-net") + 5))
      .toEqual(["--no-net", "--net-proxy-port", "<proxy-port>", "--net-proxy-socket", "<proxy-socket>"]);
  });

  test("plain --sandbox-no-net is unchanged", () => {
    const argv = build({ agentId: "codex", trust: "standard", noNet: true });
    expect(argv).toContain("--no-net");
    expect(argv).not.toContain("--net-proxy-port");
  });

  test("the child is pointed at the proxy by URL with a scheme, in both spellings, and NO_PROXY is emptied", () => {
    const env = buildSandboxEnv({ HOME: "/home/u", NO_PROXY: "example.com", HTTPS_PROXY: "http://corp:3128" },
      { trust: "standard", netProxy: { port: 45678 } });
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy"]) {
      expect(env[name], name).toBe("http://127.0.0.1:45678");
    }
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
    expect(env.HOME).toBe("/home/u");
    // Without the mode the caller's proxy settings pass as they are.
    expect(buildSandboxEnv({ HTTPS_PROXY: "http://corp:3128" }, { trust: "standard" }).HTTPS_PROXY).toBe("http://corp:3128");
  });
});

describe("session record and resume", () => {
  test("the start record carries the mode only for the process that asked for it", () => {
    const path = registryIn(makeRoot());
    expect(recordSessionStart(path, newRecord({ id: "plain", sandboxed: true, sandbox_no_net: true })).ok).toBe(true);
    PROVIDER_NET_SESSION.on = true;
    expect(recordSessionStart(path, newRecord({ id: "provider", sandboxed: true, sandbox_no_net: true })).ok).toBe(true);
    // The flag never marks a record whose sandbox has the network on.
    expect(recordSessionStart(path, newRecord({ id: "open", sandboxed: true, sandbox_no_net: false })).ok).toBe(true);
    const read = readRegistry(path);
    expect(read.outcome).toBe("ok");
    if (read.outcome !== "ok") return;
    const by = Object.fromEntries(read.file.sessions.map((entry) => [entry.id, entry.sandbox_provider_net]));
    expect(by).toEqual({ plain: undefined, provider: true, open: undefined });
  });

  test("a provider-only session resumed with no network keeps its mark and may go back", () => {
    const path = registryIn(makeRoot());
    PROVIDER_NET_SESSION.on = true;
    expect(recordSessionStart(path, newRecord({ id: "sess-1", sandboxed: true, sandbox_no_net: true })).ok).toBe(true);
    // The resume with --sandbox-no-net: the flag is off, and the resume's
    // claim made this process the record's owner before the start record.
    PROVIDER_NET_SESSION.on = false;
    expect(recordSessionStart(path, newRecord({ id: "sess-1", sandboxed: true, sandbox_no_net: true })).ok).toBe(true);
    let read = readRegistry(path);
    expect(read.outcome === "ok" && read.file.sessions[0]?.sandbox_provider_net).toBe(true);
    if (read.outcome !== "ok") return;
    seedRegistry(path, [{ ...read.file.sessions[0]!, owner_pid: 999_999, ended: "2026-12-06T00:00:00.000Z" }]);
    expect(lookupForResume(path, "sess-1", probe({ sandboxed: true, sandboxNoNet: true, sandboxProviderNet: true })).outcome).toBe("ok");
    // A record that turns the network on drops the mark with it.
    expect(recordSessionStart(path, newRecord({ id: "sess-1", sandboxed: true, sandbox_no_net: false })).ok).toBe(true);
    read = readRegistry(path);
    expect(read.outcome === "ok" && read.file.sessions[0]?.sandbox_provider_net).toBeUndefined();
  });

  test("a new session that replaces an ended record of the same id does not inherit the mark", () => {
    const path = registryIn(makeRoot());
    // An ended provider-only record another process owned.
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: true, sandbox_provider_net: true, ended: "2026-12-06T00:00:00.000Z" })]);
    expect(recordSessionStart(path, newRecord({ id: "sess-1", sandboxed: true, sandbox_no_net: true })).ok).toBe(true);
    const read = readRegistry(path);
    expect(read.outcome === "ok" && read.file.sessions[0]?.sandbox_provider_net).toBeUndefined();
  });

  test("a record with a non-boolean mode, or the mode on a record with the network on, is corrupt", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandbox_provider_net: "yes" as unknown as boolean })]);
    expect(readRegistry(path).outcome).toBe("corrupt");
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: false, sandbox_provider_net: true })]);
    expect(readRegistry(path).outcome).toBe("corrupt");
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: true, sandbox_provider_net: true })]);
    expect(readRegistry(path).outcome).toBe("ok");
  });

  const sandboxed = { sandboxed: true };
  test("a provider-only session resumes provider-only or with no network, never with the network on", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: true, sandbox_provider_net: true })]);
    expect(lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true, sandboxProviderNet: true })).outcome).toBe("ok");
    expect(lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true })).outcome).toBe("ok");
    const open = lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: false }));
    expect(open.outcome).toBe("refused");
    if (open.outcome === "refused") expect(open.reason).toContain("created with --sandbox-provider-net and cannot resume with the network on");
  });

  test("a session created with no network at all cannot gain the provider route", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandboxed: true, sandbox_no_net: true })]);
    const widened = lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true, sandboxProviderNet: true }));
    expect(widened.outcome).toBe("refused");
    if (widened.outcome === "refused") expect(widened.reason).toContain("created with --sandbox-no-net and cannot resume with --sandbox-provider-net");
    expect(lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true })).outcome).toBe("ok");
    const open = lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: false }));
    if (open.outcome === "refused") expect(open.reason).toContain("created with --sandbox-no-net and cannot resume with the network on");
  });

  test("a session created with the network on may add either restriction", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ sandboxed: true })]);
    expect(lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true, sandboxProviderNet: true })).outcome).toBe("ok");
    expect(lookupForResume(path, "sess-1", probe({ ...sandboxed, sandboxNoNet: true })).outcome).toBe("ok");
  });
});
