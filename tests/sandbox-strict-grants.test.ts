import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { strictReadOnlyRuntimeGrants, strictRuntimeGrants } from "../src/sandbox-runtime-grants.js";

// Fixture trees only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/strict-grants-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
mkdirSync(home);
const env = { HOME: home, PATH: "/usr/bin:/bin" };
// The nearest manifest above the fixture root is this repository's own.
const repoManifest = realpathSync(join(import.meta.dir, "../package.json"));
const values = (argv: string[], flag: string) => argv.slice(0, argv.indexOf("--"))
  .flatMap((value, index) => value === flag ? [argv[index + 1]!] : []);
const file = (path: string, text = "") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const dir = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const build = (command: string[], cwd: string, options: SandboxOptions, allowRo = true, environment: NodeJS.ProcessEnv = env) =>
  buildScodeCommand(command, cwd, "low", { strict: true, ...options }, "scode", environment, allowRo);

test("B1: the nearest manifest above the project is granted by exact path", () => {
  const manifest = file(join(root, "b1/package.json"), "{}");
  const cwd = dir(join(root, "b1/packages/app"));
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, cwd)).toEqual([manifest]);
  expect(strictReadOnlyRuntimeGrants(undefined, ["/bin/echo"], env, cwd)).toEqual([manifest]);
  expect(values(build(["/opt/bin/pi"], cwd, { agentId: "pi" }), "--allow-ro")).toEqual([manifest]);
  // An older scode has no read-only grant, and untrusted takes no runtime grants.
  expect(values(build(["/opt/bin/pi"], cwd, { agentId: "pi" }, false), "--allow-ro")).toEqual([]);
  expect(values(build(["/opt/bin/pi"], cwd, { agentId: "pi", trust: "untrusted" }), "--allow-ro")).toEqual([]);
  expect(values(buildScodeCommand(["/opt/bin/pi"], cwd, "low", { agentId: "pi" }, "scode", env, true), "--allow-ro")).toEqual([]);
});

test("B1: a project with its own manifest, or a symlinked parent manifest, gets no grant", () => {
  const own = dir(join(root, "b1-own/app"));
  file(join(root, "b1-own/package.json"), "{}"); file(join(own, "package.json"), "{}");
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, own)).toEqual([]);
  const linked = dir(join(root, "b1-link/app"));
  symlinkSync(file(join(root, "b1-secret"), "secret"), join(root, "b1-link/package.json"));
  // Node stops at the symlink, so the search does not continue above it.
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, linked)).toEqual([]);
  // node_modules ends a package scope: nothing in it or above it is granted, but a package inside it is found.
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, dir(join(root, "b1/node_modules")))).toEqual([]);
  file(join(root, "b1/node_modules/package.json"), "{}");
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, dir(join(root, "b1/node_modules/.bin")))).toEqual([]);
  const installed = file(join(root, "b1/node_modules/pkg/package.json"), "{}");
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, dir(join(root, "b1/node_modules/pkg/lib")))).toEqual([installed]);
  // A symlinked manifest in the project itself is where Node stops: no higher manifest is granted.
  const ownLink = dir(join(root, "b1-own-link/app"));
  writeFileSync(join(root, "b1-own-link/package.json"), "{}");
  symlinkSync(join(root, "b1-own-link/package.json"), join(ownLink, "package.json"));
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, ownLink)).toEqual([]);
  const bare = dir(join(root, "b1-bare/app"));
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env, bare)).toEqual([repoManifest]);
  expect(strictReadOnlyRuntimeGrants("gemini", ["/opt/bin/gemini"], env)).toEqual([]);
});

test("B1: a caller block or a launcher isolation block over the manifest suppresses the grant", () => {
  const manifest = file(join(root, "b1-block/package.json"), "{}");
  const cwd = dir(join(root, "b1-block/app"));
  expect(values(build(["/opt/bin/pi"], cwd, { blockPaths: [manifest] }), "--allow-ro")).toEqual([]);
  expect(values(build(["/opt/bin/pi"], cwd, { callerBlockPaths: [], blockPaths: [join(root, "b1-block")],
    harnessStateDirs: [cwd] }), "--allow-ro")).toEqual([]);
});

test("B2: gemini, qwen, and cline get no settings directory, wherever it is", () => {
  // Each directory holds settings its CLI later loads outside a sandbox;
  // ~/.gemini also holds Antigravity's login token.
  const moved = join(root, "gemini-home");
  for (const environment of [env, { ...env, GEMINI_CLI_HOME: home }, { ...env, GEMINI_CLI_HOME: moved }, { ...env, GEMINI_CLI_HOME: "relative" }]) {
    expect(strictRuntimeGrants("gemini", ["/opt/bin/gemini"], environment)).toEqual([]);
  }
  expect(strictRuntimeGrants("gemini", ["/usr/bin/env", `GEMINI_CLI_HOME=${moved}`, "/opt/bin/gemini"], env)).toEqual([]);
  expect(strictRuntimeGrants("qwen", ["/opt/bin/qwen"], env)).toEqual([]);
  expect(strictRuntimeGrants("cline", ["/opt/bin/cline"], env)).toEqual([]);
  expect(values(build(["/opt/bin/qwen"], root, { agentId: "qwen" }, false), "--allow")).toEqual([]);
  // No grant, so a block inside such a directory conflicts with nothing.
  expect(() => build(["/opt/bin/gemini"], root, { agentId: "gemini", blockPaths: [join(home, ".gemini/antigravity-cli")] })).not.toThrow();
});

test("B5 safety: goose's state grants keep the OpenCode checks", () => {
  expect(() => build(["/opt/bin/goose"], root, { agentId: "goose", blockPaths: [join(home, ".local/state/goose/logs")] })).toThrow("--sandbox-block");
  expect(() => strictRuntimeGrants("goose", ["/opt/bin/goose"], { ...env, XDG_STATE_HOME: "relative" })).toThrow("absolute path");
});

test("B3: aider and openhands get their virtual environment and a base interpreter outside the system roots", () => {
  const venv = join(root, "venvs/aider-chat"), python = join(root, "python/cpython-3.12");
  const executable = file(join(venv, "bin/aider"), "#!/bin/sh\n");
  file(join(python, "lib/python3.12/os.py")); dir(join(python, "bin"));
  file(join(venv, "pyvenv.cfg"), `home = ${join(python, "bin")}\ninclude-system-site-packages = false\n`);
  for (const agent of ["aider", "openhands"] as const) {
    expect(strictReadOnlyRuntimeGrants(agent, [executable], env)).toEqual([venv, python]);
  }
  expect(strictReadOnlyRuntimeGrants("codex", [executable], env)).toEqual([]);
  expect(values(build([executable], dir(join(root, "b3-project/package.json/..")), { agentId: "aider", blockPaths: [python] }), "--allow-ro"))
    .toContain(venv);
  file(join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
  expect(strictReadOnlyRuntimeGrants("aider", [executable], env)).toEqual([venv]);
  // A directory with site-packages but no standard library is not an interpreter.
  const userSite = dir(join(root, "user-site"));
  dir(join(userSite, "lib/python3.12/site-packages"));
  file(join(venv, "pyvenv.cfg"), `home = ${dir(join(userSite, "bin"))}\n`);
  expect(strictReadOnlyRuntimeGrants("aider", [executable], env)).toEqual([venv]);
  expect(strictReadOnlyRuntimeGrants("aider", [file(join(root, "plain/bin/aider"))], env)).toEqual([]);
});

test("B3: neither HOME nor an ancestor of HOME is granted as an environment or interpreter", () => {
  const venvHome = dir(join(root, "b3-home"));
  const inHome = file(join(venvHome, "bin/aider"));
  file(join(venvHome, "pyvenv.cfg"), "home = /usr/bin\n");
  expect(strictReadOnlyRuntimeGrants("aider", [inHome], { ...env, HOME: venvHome })).toEqual([]);
  expect(strictReadOnlyRuntimeGrants("aider", [inHome], { ...env, HOME: join(venvHome, "nested/home") })).toEqual([]);
  const venv = join(root, "b3-venv");
  const executable = file(join(venv, "bin/openhands"));
  file(join(venvHome, "lib/python3.12/os.py"));
  file(join(venv, "pyvenv.cfg"), `home = ${join(venvHome, "bin")}\n`);
  expect(strictReadOnlyRuntimeGrants("openhands", [executable], { ...env, HOME: venvHome })).toEqual([venv]);
});

test("B4: cursor gets its launcher's directory read-only", () => {
  const install = join(home, ".local/share/cursor-agent/versions/1");
  const executable = file(join(install, "cursor-agent"));
  // Without the runtime and bundle beside it, the directory is not an install to grant.
  expect(strictReadOnlyRuntimeGrants("cursor", [executable], env)).toEqual([]);
  expect(strictReadOnlyRuntimeGrants("cursor", [file(join(home, ".local/bin/cursor"))], env)).toEqual([]);
  file(join(install, "node")); file(join(install, "index.js"));
  expect(strictReadOnlyRuntimeGrants("cursor", [executable], env)).toEqual([install]);
  expect(strictReadOnlyRuntimeGrants("cursor", ["/usr/bin/env", "A=b", executable], env)).toEqual([install]);
  expect(strictReadOnlyRuntimeGrants("cursor", ["/opt/cursor/cursor-agent"], env)).toEqual([]);
  expect(strictReadOnlyRuntimeGrants("cursor", [join(home, "cursor-agent")], env)).toEqual([]);
  const argv = build([executable], dir(join(root, "b4-project")), { agentId: "cursor" });
  // Where the fixture HOME lies inside the account home (which scode blocks
  // when HOME differs), the executable also gets its exact-file grant; that
  // depends on where the checkout is, so it is left out of the comparison.
  expect(values(argv, "--allow-ro").filter((path) => path !== executable)).toEqual([repoManifest, install]);
  expect(values(argv, "--allow")).toEqual([]);
  // A block inside the granted directory wins too: the grant is omitted.
  const inner = join(install, "node");
  for (const callerBlockPaths of [[inner], []]) {
    const blocked = build([executable], root, { agentId: "cursor", blockPaths: [inner], callerBlockPaths });
    expect(values(blocked, "--allow-ro")).not.toContain(install);
    expect(values(blocked, "--block")).toContain(inner);
  }
});

test("B5: goose gets its XDG state and data directories", () => {
  expect(strictRuntimeGrants("goose", ["/opt/bin/goose"], env)).toEqual([join(home, ".local/state/goose"), join(home, ".local/share/goose")]);
  expect(strictRuntimeGrants("goose", ["/usr/bin/env", `XDG_STATE_HOME=${root}/s`, "/opt/bin/goose"], { ...env, XDG_DATA_HOME: `${root}/d` }))
    .toEqual([join(root, "s/goose"), join(root, "d/goose")]);
  expect(strictRuntimeGrants("goose", ["/opt/bin/goose"], { ...env, GOOSE_PATH_ROOT: join(root, "goose-root") })).toEqual([]);
});

test("B6: OpenCode's install directory is read-only when scode has read-only grants", () => {
  const executable = join(home, ".opencode/bin/opencode");
  const cwd = dir(join(root, "b6-project"));
  // A home without the install directory (a private home) holds no executable
  // there: OpenCode creates it, so it stays writable and gets no read-only grant.
  expect(strictRuntimeGrants("opencode", ["/opt/bin/opencode"], env, undefined, undefined, true)).toContain(join(home, ".opencode"));
  expect(strictReadOnlyRuntimeGrants("opencode", ["/opt/bin/opencode"], env)).toEqual([]);
  dir(join(home, ".opencode/bin"));
  expect(strictRuntimeGrants("opencode", ["/opt/bin/opencode"], env, undefined, undefined, true)).not.toContain(join(home, ".opencode"));
  const argv = build([executable], cwd, { agentId: "opencode" });
  expect(values(argv, "--allow-ro").filter((path) => path !== executable)).toEqual([repoManifest, join(home, ".opencode")]);
  expect(values(argv, "--allow")).toEqual([join(home, ".local/state/opencode"), join(home, ".cache/opencode")]);
  expect(() => build([executable], cwd, { agentId: "opencode" }, false)).toThrow("writable executable grant");
  const wrapped = build(["/usr/bin/env", "A=b", executable], cwd, { agentId: "opencode" });
  expect(values(wrapped, "--allow-ro")).toEqual([executable, repoManifest, join(home, ".opencode")]);
  // A caller block over the install directory wins over the grant.
  expect(values(build(["/opt/bin/opencode"], cwd, { agentId: "opencode", blockPaths: [join(home, ".opencode")] }), "--allow-ro"))
    .toEqual([repoManifest]);
  const redirected = dir(join(root, "b6-home"));
  symlinkSync(home, join(redirected, ".opencode"));
  // A symlinked install directory is not a directory to grant read-only; the state grant refuses it.
  expect(() => strictRuntimeGrants("opencode", ["/opt/bin/opencode"], { ...env, HOME: redirected }, undefined, undefined, true)).toThrow("redirected by a symlink");
  expect(() => build(["/opt/bin/opencode"], cwd, { agentId: "opencode" }, true, { ...env, HOME: redirected })).toThrow("redirected by a symlink");
});

test("B8: kimi gets the shared skills directory only under the launch HOME", () => {
  const kimiHome = dir(join(root, "kimi-home"));
  const kimiEnv = { ...env, HOME: kimiHome };
  expect(strictReadOnlyRuntimeGrants("kimi", ["/opt/bin/kimi"], kimiEnv)).toEqual([]);
  const agents = dir(join(kimiHome, ".agents"));
  expect(strictReadOnlyRuntimeGrants("kimi", ["/opt/bin/kimi"], kimiEnv)).toEqual([agents]);
  expect(strictReadOnlyRuntimeGrants("kimi", ["/usr/bin/env", "KIMI_CODE_HOME=/k", "/opt/bin/kimi"], kimiEnv)).toEqual([agents]);
  expect(strictReadOnlyRuntimeGrants("codex", ["/opt/bin/codex"], kimiEnv)).toEqual([]);
  const privateHome = dir(join(root, "kimi-private"));
  dir(join(privateHome, ".agents"));
  expect(strictReadOnlyRuntimeGrants("kimi", ["/usr/bin/env", `HOME=${privateHome}`, "/opt/bin/kimi"], kimiEnv)).toEqual([]);
  const linkedHome = dir(join(root, "kimi-linked"));
  symlinkSync(agents, join(linkedHome, ".agents"));
  expect(strictReadOnlyRuntimeGrants("kimi", ["/opt/bin/kimi"], { ...env, HOME: linkedHome })).toEqual([]);
  expect(values(build(["/opt/bin/kimi"], dir(join(root, "b8-project")), { agentId: "kimi" }, true, kimiEnv), "--allow-ro"))
    .toEqual([repoManifest, agents]);
});

const scode = Bun.which("scode");
test.skipIf(process.platform !== "darwin" || scode === null)("macOS scode reads the granted manifest and nothing beside it", async () => {
  const parent = join(root, "real");
  const manifest = file(join(parent, "package.json"), '{"name":"strict-grant-fixture"}\n');
  const sibling = file(join(parent, "sibling.txt"), "strict-grant-canary\n");
  const project = dir(join(parent, "project"));
  const config = file(join(root, "scode.yaml"));
  for (const allowRo of [true, false]) {
    const argv = build(["/bin/cat", manifest, sibling], project, { noNet: true }, allowRo);
    argv[0] = scode!;
    expect(values(argv, "--allow-ro")).toEqual(allowRo ? [manifest] : []);
    argv.splice(1, 0, "--no-credential-sync", "--config", config);
    // Scode keeps the account HOME; the fixture HOME only shapes the argv.
    const child = Bun.spawn(argv, { cwd: project, env: { ...env, HOME: homedir() }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).not.toBe(0);
    expect(stdout.includes("strict-grant-fixture")).toBe(allowRo);
    expect(stdout).not.toContain("strict-grant-canary");
    expect(stderr).toContain("Operation not permitted");
  }
}, 20_000);
