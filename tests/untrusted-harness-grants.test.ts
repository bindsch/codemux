/**
 * Review 12, K2. `--sandbox-trust untrusted` is the preset for hostile
 * repositories: "Harness state is denied" (docs/autonomy-and-sandboxing.md).
 * A strict Kimi launch granted the operator's `~/.kimi-code/credentials`
 * and `oauth` directories read-write at that level. For every agent, the
 * previewed scode command of an untrusted run grants nothing writable in
 * an operator harness home, except a private directory codemux creates
 * there for the launch (`.codemux-hermetic` and the like, which
 * docs/isolation.md names). Previews only: nothing is launched.
 *
 * Review 20 widened the check. It also refuses a writable grant of HOME or
 * of a directory that holds HOME, and of every harness cache and state
 * location (`~/.opencode`, and the harness directories under the XDG
 * cache, state, data, and config roots, at their default places and at
 * relocated ones). A second set of previews runs `--sandbox-strict` at
 * the standard and trusted levels, where the operator's own locations a
 * harness later loads code or settings from must stay unwritable too: a
 * strict OpenCode run was granted its real cache and state directories.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { AGENT_IDS, getAdapter } from "../src/adapters/index.js";
import { linkAccountKeychain } from "../src/darwin-keychain-home.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/untrusted-grants-")));
const versions: Record<string, string> = { codex: "codex-cli 0.166.0", "cursor-agent": "2026.11.05",
  aider: "aider 0.86.2", copilot: "Copilot binary version: 1.0.103", openhands: "OpenHands CLI 1.16.0" };
const fake = createFakeBinaryEnv({
  ...Object.fromEntries([...AGENT_IDS, "cursor-agent"].map((agent) => [agent,
    `case "$1" in --version|--binary-version) echo '${versions[agent] ?? "99.0.0"}'; exit 0;; esac\necho 'unexpected harness launch' >&2; exit 99`])),
  scode: 'if [ "$1" = "--help" ]; then echo --keep-env; exit 0; fi\necho "unexpected sandbox launch" >&2; exit 99',
});
afterAll(() => { fake.cleanup(); rmSync(root, { recursive: true, force: true }); });

/** The operator's harness homes, relative to HOME. */
const HARNESS_HOMES = [".claude", ".qwen", ".codex", ".gemini", ".kimi-code", ".copilot", ".factory", ".pi", ".cline", ".aider",
  ".openhands", ".cursor", ".opencode"];
/** Harness directories under each XDG root. */
const XDG_HARNESS = ["opencode", "goose"];
/** What an unsandboxed harness later loads code or settings from. A strict
 * run at any trust level gets none of it writable (docs/isolation.md). */
const STRICT_NEVER_WRITABLE = [".opencode", ".gemini", ".qwen", ".cline"];

interface Roots { home: string; cache: string; state: string; data: string; config: string }

/** Every operator harness location of one fixture: the homes, and the
 * harness directories under the XDG roots in use and under the default ones. */
function harnessLocations(roots: Roots): string[] {
  const xdg = [roots.cache, roots.state, roots.data, roots.config,
    ...[".cache", ".local/state", ".local/share", ".config"].map((directory) => join(roots.home, directory))];
  return [...new Set([...HARNESS_HOMES.map((directory) => join(roots.home, directory)),
    ...xdg.flatMap((directory) => XDG_HARNESS.map((name) => join(directory, name)))])];
}

/** The locations a strict run must not write: OpenCode's code cache and
 * state at every root, and the settings homes. */
function strictLocations(roots: Roots): string[] {
  return [...STRICT_NEVER_WRITABLE.map((directory) => join(roots.home, directory)),
    ...[roots.cache, roots.state, join(roots.home, ".cache"), join(roots.home, ".local/state")].map((directory) => join(directory, "opencode"))];
}

/** Whether `path` is inside `home` and not in a private directory codemux made there. */
function operatorState(home: string, path: string): boolean {
  if (path !== home && !path.startsWith(home + sep)) return false;
  const below = path === home ? "" : path.slice(home.length + 1).split(sep)[0]!;
  return !below.startsWith(".codemux");
}

/** Whether `path` is HOME or a directory that holds it. */
const holdsHome = (home: string, path: string): boolean => path === home || path === "/" || home.startsWith(path + sep);

async function preview(agent: string, name: string, override: boolean, policy: string[], relocated: boolean) {
  const home = join(root, name), cwd = join(home, "project"), temp = join(home, "tmp");
  const roots: Roots = relocated
    ? { home, cache: join(home, "xdg/cache"), state: join(home, "xdg/state"), data: join(home, "xdg/data"), config: join(home, "xdg/config") }
    : { home, cache: join(home, ".cache"), state: join(home, ".local/state"), data: join(home, ".local/share"), config: join(home, ".config") };
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(temp);
  for (const directory of harnessLocations(roots)) mkdirSync(directory, { recursive: true });
  // Kimi's login directory, as a logged-in operator has it.
  mkdirSync(join(home, ".kimi-code", "credentials"));
  writeFileSync(join(home, ".kimi-code", "credentials", "kimi-code.json"), "{}", { mode: 0o600 });
  linkAccountKeychain(home);
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  const env = { ...fake.env, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
    ...(agent === "zai" ? { ZAI_API_KEY: "synthetic" } : {}),
    XDG_CONFIG_HOME: roots.config, XDG_DATA_HOME: roots.data, XDG_STATE_HOME: roots.state, XDG_CACHE_HOME: roots.cache,
    CODEMUX_CALL_LOG: join(home, "calls.jsonl"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...(override ? { [`${prefix}BASE_URL`]: "https://provider.invalid/v1", [`${prefix}API_KEY`]: "synthetic", [`${prefix}MODEL`]: "synthetic-model" } : {}) };
  const result = await runCli(["run", "-a", agent, "--sandbox", ...policy, "--print-sandbox", "--cwd", cwd, "-p", "unused"], env);
  const argv = result.exitCode === 0 ? result.stdout.trimEnd().split("\n") : [];
  const end = argv.indexOf("--");
  const writable = argv.slice(0, end === -1 ? argv.length : end)
    .flatMap((value, index) => value === "--allow" || value === "--allow-staged" ? [argv[index + 1]!] : []);
  return { result, home, roots, writable };
}

const variants = AGENT_IDS.flatMap((agent) =>
  getAdapter(agent, {}).capabilities().supportsProviderOverride ? [[agent, false], [agent, true]] as const : [[agent, false]] as const);
const layouts = variants.flatMap(([agent, override]) => [[agent, override, false], [agent, override, true]] as const);

test.each(layouts)("%s under untrusted (provider override: %p, relocated XDG roots: %p) is granted nothing writable in an operator harness location", async (agent, override, relocated) => {
  const { result, home, roots, writable } = await preview(agent, `${agent}-${override}-${relocated}`, override, ["--sandbox-trust", "untrusted"], relocated);
  // A refusal grants nothing. Anything else must be a preview.
  expect([0, 64], result.stderr).toContain(result.exitCode);
  expect(result.stderr).not.toContain("unexpected harness launch");
  expect(result.stderr).not.toContain("unexpected sandbox launch");
  expect(writable.filter((path) => harnessLocations(roots).some((directory) => operatorState(directory, path)))).toEqual([]);
  expect(writable.filter((path) => holdsHome(home, path))).toEqual([]);
  if (agent !== "kimi") return;
  if (override) {
    // The provider's key replaces the login: the private home alone is granted.
    expect(result.exitCode, result.stderr).toBe(0);
    expect(writable.some((path) => path.startsWith(join(home, ".kimi-code", ".codemux-hermetic") + sep))).toBe(true);
  } else {
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain("kimi --sandbox-trust untrusted: the launch needs the operator's Kimi login");
  }
});

const strictLayouts = layouts.flatMap(([agent, override, relocated]) =>
  (["standard", "trusted"] as const).map((trust) => [agent, trust, override, relocated] as const));

test.each(strictLayouts)("%s under --sandbox-strict at %s trust (provider override: %p, relocated XDG roots: %p) is granted no location an unsandboxed harness loads from", async (agent, trust, override, relocated) => {
  const { result, home, roots, writable } = await preview(agent, `${agent}-strict-${trust}-${override}-${relocated}`, override,
    ["--sandbox-strict", "--sandbox-trust", trust], relocated);
  expect([0, 64], result.stderr).toContain(result.exitCode);
  expect(result.stderr).not.toContain("unexpected harness launch");
  expect(result.stderr).not.toContain("unexpected sandbox launch");
  expect(writable.filter((path) => strictLocations(roots).some((directory) => operatorState(directory, path)))).toEqual([]);
  expect(writable.filter((path) => holdsHome(home, path))).toEqual([]);
  // The OpenCode preview must be a launch, so the check above saw its grants.
  if (agent === "opencode") expect(result.exitCode, result.stderr).toBe(0);
});
