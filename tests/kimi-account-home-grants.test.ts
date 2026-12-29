// scode blocks the whole account home when HOME names another directory.
// A Kimi brand home under that HOME whose login is a symlink into the
// account home then lost its tokens and its refresh lock (the hermetic
// session check on macOS, live gate of 2026-12-24).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantKimiSessionLogin, kimiAccountHomeGrants } from "../src/session/kimi-account-home-grants.js";
import type { SandboxOptions } from "../src/sandbox.js";
import { UsageRefusalError } from "../src/validation.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** An account home with a signed-in brand home, and a stand-in home outside
 * it whose brand home links the login, as the session check plants it. */
function fixture() {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-account-grants-")));
  roots.push(root);
  const account = join(root, "account"), standIn = join(root, "elsewhere", "operator");
  const real = join(account, ".kimi-code"), brand = join(standIn, ".kimi-code");
  for (const path of [join(real, "credentials"), join(real, "oauth"), brand]) mkdirSync(path, { recursive: true, mode: 0o700 });
  symlinkSync(join(real, "credentials"), join(brand, "credentials"), "dir");
  symlinkSync(join(real, "oauth"), join(brand, "oauth"), "dir");
  return { account, standIn, real, brand };
}

test("a login linked into the blocked account home is granted by its resolved path", () => {
  const f = fixture();
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [f.account]))
    .toEqual([join(f.real, "credentials"), join(f.real, "oauth")]);
});

test("nothing is granted when scode blocks no account home", () => {
  const f = fixture();
  expect(kimiAccountHomeGrants({ HOME: f.account }, f.real, [])).toEqual([]);
});

test("a login outside the blocked account home needs no grant", () => {
  const f = fixture();
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [join(f.account, "..", "another")])).toEqual([]);
});

test("a brand home without a login directory gets no grant", () => {
  const f = fixture();
  rmSync(join(f.brand, "oauth"));
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [f.account])).toEqual([join(f.real, "credentials")]);
});

test("the grants join the session's state directories once", () => {
  const f = fixture();
  const options: SandboxOptions = { harnessStateDirs: ["/state"] };
  grantKimiSessionLogin(options, { HOME: f.standIn }, f.brand, [f.account]);
  grantKimiSessionLogin(options, { HOME: f.standIn }, f.brand, [f.account]);
  expect(options.harnessStateDirs).toEqual(["/state", join(f.real, "credentials"), join(f.real, "oauth")]);
});

// Review of 2026-12-28, round 6: a session that authenticates by a key was
// granted the operator's credential and refresh-lock directories.
test("a session whose config authenticates by a key alone gets no login grant", () => {
  const f = fixture();
  const model = 'default_model = "m"\n[models.m]\nprovider = "p"\nmodel = "m"\n';
  const key = `${model}[providers.p]\ntype = "kimi"\napi_key_env = "KIMI_API_KEY"\n`;
  const signedIn = `${model}[providers.p]\ntype = "kimi"\n[providers.p.oauth]\nstorage = "file"\nkey = "kimi-code"\n`;
  const service = `${key}[services.moonshot_search.oauth]\nstorage = "file"\nkey = "kimi-code"\n`;
  const both = [join(f.real, "credentials"), join(f.real, "oauth")];
  for (const [config, granted] of [
    [key, []],
    [key.replace('api_key_env = "KIMI_API_KEY"', 'api_key = "synthetic"'), []],
    [signedIn, both],
    [service, both],
    ["not toml [", both],
  ] as const) {
    writeFileSync(join(f.brand, "config.toml"), config);
    // The variable alone does not replace a login the config names: Kimi reads
    // it only where the config declares it.
    for (const env of [{}, { KIMI_API_KEY: "synthetic-key", OPENAI_API_KEY: "synthetic-key" }]) {
      const options: SandboxOptions = {};
      grantKimiSessionLogin(options, { HOME: f.standIn, ...env }, f.brand, [f.account]);
      expect(options.harnessStateDirs ?? []).toEqual([...granted]);
    }
  }
});

test("a launch without a sandbox is left alone", () => {
  const f = fixture();
  expect(() => grantKimiSessionLogin(undefined, { HOME: f.standIn }, f.brand, [f.account])).not.toThrow();
});

test("a caller block over the login is refused instead of reopened", () => {
  const f = fixture();
  const options: SandboxOptions = { blockPaths: [join(f.real, "credentials")] };
  expect(() => grantKimiSessionLogin(options, { HOME: f.standIn }, f.brand, [f.account])).toThrow(UsageRefusalError);
  expect(options.harnessStateDirs).toBeUndefined();
});

test("a link repointed at another part of the account home is not granted", () => {
  // The brand home is writable from inside a sandboxed run under that HOME:
  // a planted link must not turn the login grant into a grant of `.ssh` or
  // of the account home itself.
  const f = fixture();
  const ssh = join(f.account, ".ssh");
  mkdirSync(ssh, { mode: 0o700 });
  rmSync(join(f.brand, "credentials"));
  symlinkSync(ssh, join(f.brand, "credentials"), "dir");
  rmSync(join(f.brand, "oauth"));
  symlinkSync(f.account, join(f.brand, "oauth"), "dir");
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [f.account])).toEqual([]);
  const options: SandboxOptions = { enabled: true } as SandboxOptions;
  grantKimiSessionLogin(options, { HOME: f.standIn }, f.brand, [f.account]);
  expect(options.harnessStateDirs ?? []).toEqual([]);
});

test("the credentials name must resolve to the credentials store, not to the lock directory", () => {
  const f = fixture();
  rmSync(join(f.brand, "credentials"));
  symlinkSync(join(f.real, "oauth"), join(f.brand, "credentials"), "dir");
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [f.account])).toEqual([join(f.real, "oauth")]);
});

test("an account store that is itself a link is granted by where it resolves", () => {
  // The operator keeps ~/.kimi-code/credentials in a dotfiles directory.
  const f = fixture();
  const dotfiles = join(f.account, "dotfiles", "kimi-credentials");
  mkdirSync(dotfiles, { recursive: true, mode: 0o700 });
  rmSync(join(f.real, "credentials"), { recursive: true });
  symlinkSync(dotfiles, join(f.real, "credentials"), "dir");
  expect(kimiAccountHomeGrants({ HOME: f.standIn }, f.brand, [f.account])).toEqual([dotfiles, join(f.real, "oauth")]);
});

test("a brand home that is no session check never grants the working directory's own folders (review 2026-12-29)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-kimi-cwd-")));
  const before = process.cwd();
  try {
    const account = join(root, "account"), brand = join(root, "brand"), project = join(root, "project");
    for (const dir of [join(account, ".kimi-code/credentials"), brand, join(project, "credentials"), join(project, "oauth")]) mkdirSync(dir, { recursive: true });
    // A sandboxed run can write the brand home, so it can point there.
    symlinkSync(join(project, "credentials"), join(brand, "credentials"));
    symlinkSync(join(project, "oauth"), join(brand, "oauth"));
    process.chdir(project);
    for (const platform of ["linux", "darwin"] as const) expect(kimiAccountHomeGrants({ HOME: root }, brand, [account], platform)).toEqual([]);
  } finally { process.chdir(before); rmSync(root, { recursive: true, force: true }); }
});
