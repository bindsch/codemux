import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { accountHome, setScodeAccountHomeForTests } from "../src/account-home.js";
import { applyHarnessHomeSandboxBlocks } from "../src/launch/harness-home-sandbox.js";
import { buildScodeCommand, scodeAccountHomeBlock, type SandboxOptions } from "../src/sandbox.js";

// Live gate 2026-11-12, OpenCode K: the probe plants a synthetic HOME, and
// scode 0.6.6 then blocks the real account home wholesale. The harness
// binary in the real home (~/.opencode/bin/opencode) was denied with
// "env: ...: Operation not permitted" because no grant matched it.

test("the account home blocks only when HOME names a different directory", () => {
  const account = process.cwd();
  expect(scodeAccountHomeBlock({ HOME: account }, account)).toEqual([]);
  expect(scodeAccountHomeBlock({ HOME: join(account, "src") }, account)).toEqual([account]);
  expect(scodeAccountHomeBlock({ HOME: join(account, "missing-home") }, account)).toEqual([]);
  expect(scodeAccountHomeBlock({ HOME: join(account, "src") }, null)).toEqual([]);
});

test.skipIf(accountHome() === null)("the account home comes from the password database, not HOME", () => {
  const other = join(process.cwd(), "scratch", "fix", "other-home");
  mkdirSync(other, { recursive: true });
  try {
    const child = Bun.spawnSync([process.execPath, "-e",
      'import { accountHome } from "./src/account-home.ts"; console.log(accountHome());'],
      { cwd: process.cwd(), env: { ...process.env, HOME: other } });
    expect(child.stdout.toString().trim()).toBe(accountHome()!);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

// The account home is a fixture directory, so the result does not depend
// on the machine's own home. The grant is read-only: the writable grant
// this test first expected is now a refusal (CI run of 2026-12-26).
test("a synthetic HOME grants the harness binary under the account home, read-only", () => {
  const base = join(process.cwd(), "scratch", "fix", "account-home-grant");
  mkdirSync(join(base, "account", ".opencode", "bin"), { recursive: true });
  const account = realpathSync(join(base, "account"));
  const binary = join(account, ".opencode", "bin", "opencode");
  const synthetic = join(base, "synthetic-home");
  const privateHome = join(base, "caller");
  mkdirSync(synthetic, { recursive: true });
  const options: SandboxOptions = {};
  applyHarnessHomeSandboxBlocks(options, privateHome, [join(synthetic, ".opencode")]);
  const command = ["/usr/bin/env", `HOME=${privateHome}`, binary, "run"];
  const build = (env: NodeJS.ProcessEnv, readOnlyGrants: boolean) =>
    buildScodeCommand(command, process.cwd(), "read-only", options, undefined, env, readOnlyGrants, false, false, "darwin");
  const values = (argv: string[], flag: string) => argv.flatMap((arg, i) => arg === flag ? [argv[i + 1]] : []);
  setScodeAccountHomeForTests(account);
  try {
    const granted = build({ HOME: synthetic }, true);
    expect(values(granted, "--allow-ro")).toContain(binary);
    // Never writable: a scode without read-only grants refuses the launch.
    expect(values(granted, "--allow")).not.toContain(binary);
    expect(() => build({ HOME: synthetic }, false)).toThrow("never grants it writable");
    // With the real HOME, scode adds no account-home block, so no grant either.
    const real = build({ HOME: account }, true);
    expect([...values(real, "--allow-ro"), ...values(real, "--allow")]).not.toContain(binary);
  } finally {
    setScodeAccountHomeForTests(undefined);
    rmSync(base, { recursive: true, force: true });
  }
});
