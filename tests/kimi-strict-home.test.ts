/**
 * The private Kimi home of a strict sandbox launch (src/kimi-run-policy.ts):
 * the sandbox is granted that home and the two shared login directories,
 * never the operator's `.kimi-code` itself.
 */
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KimiAdapter } from "../src/adapters/kimi.js";
import { KIMI_SKIP_MIGRATION_MARKER, relinkKimiSessionHome } from "../src/kimi-hermetic.js";
import { prepareStrictTuiLaunch } from "../src/strict-tui-launch.js";
import { createKimiPolicyHome, kimiStrictLaunch, kimiStrictPlan, openKimiStrictSessionHome, populateKimiPolicySessionHome } from "../src/kimi-run-policy.js";
import type { SandboxOptions } from "../src/sandbox.js";
import type { RunRequest } from "../src/types.js";

function fixture() {
  const scratch = join(import.meta.dir, "../scratch");
  mkdirSync(scratch, { recursive: true });
  const home = realpathSync(mkdtempSync(join(scratch, "kimi-strict-")));
  const brand = join(home, ".kimi-code");
  const cwd = join(home, "work");
  mkdirSync(join(brand, "credentials"), { recursive: true });
  mkdirSync(join(brand, "logs"));
  mkdirSync(join(brand, "hooks"));
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(brand, "credentials", "kimi.json"), "original");
  writeFileSync(join(brand, "config.toml"), 'default_model = "example"\n');
  writeFileSync(join(brand, "AGENTS.md"), "operator instructions\n");
  const adapter = new KimiAdapter({ HOME: home, KIMI_CODE_TRUST_WORKSPACE: "true" }, home);
  const request: RunRequest = { agent: "kimi", prompt: "hello", cwd, autonomy: "low", sandboxed: true };
  return { home, brand, cwd, adapter, request, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("strict selects the private home; untrusted input does too", () => {
  expect(kimiStrictLaunch({ strict: true })).toBe(true);
  expect(kimiStrictLaunch({}, "untrusted")).toBe(true);
  expect(kimiStrictLaunch({}, "standard")).toBe(false);
  expect(kimiStrictLaunch(undefined, "untrusted")).toBe(false);
});

test("a strict run home copies the config and instructions, links only the login, and grants three directories", () => {
  const f = fixture();
  const sandbox: SandboxOptions = { strict: true };
  const home = createKimiPolicyHome(f.brand, f.request, false, { sandbox, login: true });
  try {
    expect(home.strict).toBe(true);
    expect(readFileSync(join(home.kimiHome, "config.toml"), "utf8")).toBe('default_model = "example"\n');
    expect(lstatSync(join(home.kimiHome, "AGENTS.md")).isFile()).toBe(true);
    expect(readFileSync(join(home.kimiHome, "AGENTS.md"), "utf8")).toBe("operator instructions\n");
    const links = readdirSync(home.kimiHome).filter((name) => lstatSync(join(home.kimiHome, name)).isSymbolicLink()).sort();
    expect(links).toEqual(["credentials", "oauth"]);
    expect(sandbox.harnessStateDirs).toEqual([home.home, join(f.brand, "credentials"), join(f.brand, "oauth")]);
    expect(sandbox.harnessStateDirs).not.toContain(f.brand);
  } finally { home.finalize(); f.cleanup(); }
});

test("without strict the policy home keeps its links and grants nothing", () => {
  const f = fixture();
  const home = createKimiPolicyHome(f.brand, { ...f.request, web: false }, false);
  try {
    expect(home.strict).toBeUndefined();
    expect(lstatSync(join(home.kimiHome, "logs")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(home.kimiHome, "AGENTS.md")).isSymbolicLink()).toBe(true);
  } finally { home.finalize(); f.cleanup(); }
});

test("a caller block over the shared login directory refuses the strict launch and removes the home", () => {
  const f = fixture();
  const sandbox: SandboxOptions = { strict: true, blockPaths: [join(f.brand, "credentials")] };
  try {
    expect(() => createKimiPolicyHome(f.brand, f.request, false, { sandbox, login: true })).toThrow("covers the launch's own harness state directory");
    expect(sandbox.harnessStateDirs).toBeUndefined();
    expect(readdirSync(join(f.brand, ".codemux-hermetic")).filter((name) => !name.startsWith("."))).toEqual([]);
  } finally { f.cleanup(); }
});

test("a symlinked instruction file is not copied into a strict home", () => {
  const f = fixture();
  rmSync(join(f.brand, "AGENTS.md"));
  writeFileSync(join(f.home, "elsewhere.md"), "outside\n");
  symlinkSync(join(f.home, "elsewhere.md"), join(f.brand, "AGENTS.md"));
  const home = createKimiPolicyHome(f.brand, f.request, false, { sandbox: { strict: true }, login: true });
  try {
    expect(lstatSync(join(home.kimiHome, "AGENTS.md"), { throwIfNoEntry: false })).toBeUndefined();
  } finally { home.finalize(); f.cleanup(); }
});

test("a strict TUI takes the strict run's private home, which carries Kimi's skip-migration marker", () => {
  const f = fixture();
  const sandbox: SandboxOptions = { strict: true };
  const launch = prepareStrictTuiLaunch(f.adapter, sandbox, { cwd: f.cwd, autonomy: "read-only" });
  try {
    expect(launch.command[0]).toBe("env");
    const kimiHome = launch.command[1]!.replace(/^KIMI_CODE_HOME=/, "");
    expect(launch.command[1]).toBe(`KIMI_CODE_HOME=${kimiHome}`);
    expect(launch.command.slice(2)).toEqual(f.adapter.buildTuiCommand(undefined, "read-only"));
    expect(sandbox.harnessStateDirs?.some((dir) => kimiHome.startsWith(`${dir}/`))).toBe(true);
    // Without the marker Kimi 2.10.0 opens "Migrate from kimi-cli" on a
    // new home beside a legacy ~/.kimi and never reaches the prompt.
    expect(existsSync(join(kimiHome, KIMI_SKIP_MIGRATION_MARKER))).toBe(true);
  } finally { launch.cleanup(); f.cleanup(); }
});

test("the adapter runs a strict launch from the private home and a plain one from the operator's", () => {
  const f = fixture();
  const sandbox: SandboxOptions = { strict: true };
  const context = f.adapter.prepareRun(f.request, "standard", sandbox);
  try {
    const argv = f.adapter.buildRunCommand(f.request, context);
    expect(argv.slice(0, 3)).toEqual(["env", `KIMI_CODE_HOME=${context.kimiHermeticHome!.kimiHome}`, "kimi"]);
    expect(sandbox.harnessStateDirs).toContain(context.kimiHermeticHome!.home);
    const plain = f.adapter.prepareRun(f.request, "standard", {});
    try {
      expect(plain.kimiHermeticHome).toBeUndefined();
      expect(f.adapter.buildRunCommand(f.request, plain)[0]).toBe("kimi");
    } finally { f.adapter.cleanupRunSync(plain); }
  } finally { f.adapter.cleanupRunSync(context); f.cleanup(); }
});

test("a strict session home is created without operator links, and a strict resume removes the ones it finds", () => {
  const f = fixture();
  try {
    const created = join(f.home, "session-a");
    mkdirSync(created);
    populateKimiPolicySessionHome(created, f.brand, true);
    const brandHome = join(created, ".kimi-code");
    expect(readdirSync(brandHome).filter((name) => lstatSync(join(brandHome, name)).isSymbolicLink()).sort()).toEqual(["credentials", "oauth"]);

    const older = join(f.home, "session-b");
    mkdirSync(older);
    populateKimiPolicySessionHome(older, f.brand);
    const olderBrand = join(older, ".kimi-code");
    expect(lstatSync(join(olderBrand, "logs")).isSymbolicLink()).toBe(true);
    const sandbox: SandboxOptions = { strict: true };
    openKimiStrictSessionHome({ sandbox, login: true }, f.brand, older, false);
    expect(readdirSync(olderBrand).filter((name) => lstatSync(join(olderBrand, name)).isSymbolicLink()).sort()).toEqual(["credentials", "oauth"]);
    // Only the links went; their targets in the operator's home are untouched.
    expect(lstatSync(join(f.brand, "logs")).isDirectory()).toBe(true);
    expect(readFileSync(join(f.brand, "AGENTS.md"), "utf8")).toBe("operator instructions\n");
    expect(sandbox.harnessStateDirs).toEqual([older, join(f.brand, "credentials"), join(f.brand, "oauth")]);
  } finally { f.cleanup(); }
});

// Review of 2026-12-11: `credentials -> /` became `scode --allow /`.
test("a login directory redirected by a symlink refuses the strict launch", () => {
  const f = fixture();
  rmSync(join(f.brand, "credentials"), { recursive: true });
  mkdirSync(join(f.home, "elsewhere"));
  symlinkSync(join(f.home, "elsewhere"), join(f.brand, "credentials"));
  const sandbox: SandboxOptions = { strict: true };
  try {
    expect(() => createKimiPolicyHome(f.brand, f.request, false, { sandbox, login: true })).toThrow("is not a directory of its own inside the Kimi home");
    expect(sandbox.harnessStateDirs).toBeUndefined();
    rmSync(join(f.brand, "credentials"));
    mkdirSync(join(f.brand, "credentials"));
    mkdirSync(join(f.home, "locks"));
    rmSync(join(f.brand, "oauth"), { recursive: true, force: true });
    symlinkSync(join(f.home, "locks"), join(f.brand, "oauth"));
    expect(() => createKimiPolicyHome(f.brand, f.request, false, { sandbox, login: true })).toThrow("is not a directory of its own inside the Kimi home");
  } finally { f.cleanup(); }
});

// Review 12, K1: the earlier turn's child could write the session home. With
// `.kimi-code` replaced by a link, the resume removed the links of the
// directory it pointed at.
test("a strict resume refuses a session home whose .kimi-code is a link and removes nothing through it", () => {
  const f = fixture();
  try {
    const session = join(f.home, "session-c");
    mkdirSync(session);
    populateKimiPolicySessionHome(session, f.brand);
    const outside = join(f.home, "outside-bin");
    mkdirSync(outside);
    symlinkSync("/bin/sh", join(outside, "tool"));
    symlinkSync(join(f.brand, "credentials"), join(outside, "credentials"));
    rmSync(join(session, ".kimi-code"), { recursive: true });
    symlinkSync(outside, join(session, ".kimi-code"));
    const sandbox: SandboxOptions = { strict: true };
    expect(() => openKimiStrictSessionHome({ sandbox, login: true }, f.brand, session, false)).toThrow("is not a real directory");
    expect(() => relinkKimiSessionHome(session, f.brand)).toThrow("is not a real directory");
    expect(readdirSync(outside).sort()).toEqual(["credentials", "tool"]);
    expect(lstatSync(join(outside, "tool")).isSymbolicLink()).toBe(true);
    expect(sandbox.harnessStateDirs).toBeUndefined();
  } finally { f.cleanup(); }
});

// Review 12, K2: an untrusted sandbox was granted the operator's login directories read-write.
test("untrusted refuses a launch that needs the operator's login; a provider override grants the private home alone", () => {
  const f = fixture();
  try {
    expect(() => kimiStrictPlan({ trust: "untrusted" }, "untrusted", false)).toThrow("is granted nothing in the operator's Kimi home");
    expect(() => kimiStrictPlan({}, "untrusted", false)).toThrow("kimi --sandbox-trust untrusted");
    expect(kimiStrictPlan({ strict: true }, "standard", false)?.login).toBe(true);
    expect(kimiStrictPlan({ strict: true }, "standard", true)?.login).toBe(false);
    expect(kimiStrictPlan({}, "standard", false)).toBeUndefined();
    expect(() => f.adapter.prepareRun(f.request, "untrusted", { trust: "untrusted" })).toThrow("kimi --sandbox-trust untrusted");
    expect(() => f.adapter.prepareRun(f.request, "untrusted", { trust: "untrusted" }, { printOnly: true })).toThrow("kimi --sandbox-trust untrusted");
    expect(readdirSync(f.brand)).not.toContain(".codemux-hermetic");

    const override = new KimiAdapter({ HOME: f.home, KIMI_CODE_TRUST_WORKSPACE: "true", CODEMUX_KIMI_PROVIDER_BASE_URL: "https://provider.invalid/v1",
      CODEMUX_KIMI_PROVIDER_API_KEY: "synthetic", CODEMUX_KIMI_PROVIDER_MODEL: "synthetic-model" }, f.home);
    for (const sandbox of [{ trust: "untrusted" } as SandboxOptions, { strict: true } as SandboxOptions]) {
      const context = override.prepareRun(f.request, sandbox.trust, sandbox);
      try {
        expect(sandbox.harnessStateDirs).toEqual([context.kimiHermeticHome!.home]);
      } finally { override.cleanupRunSync(context); }
    }
  } finally { f.cleanup(); }
});
