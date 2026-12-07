import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildScodeCommand } from "../src/sandbox.js";

// On Linux scode shows the sandbox only the system roots, HOME and the
// project. An env-wrapped harness installed elsewhere (a bun prefix beside
// HOME, seen live on 2026-12-07 with agy) did not exist inside the sandbox:
// "env: '<prefix>/bin/agy': No such file or directory".
mkdirSync(join(import.meta.dir, "../scratch/fix"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/linux-wrapped-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cwd = join(root, "project");
const binary = join(root, "prefix", "bin", "harness");
mkdirSync(cwd);
mkdirSync(join(root, "prefix", "bin"), { recursive: true });
writeFileSync(binary, "#!/bin/sh\n");
chmodSync(binary, 0o755);

const values = (argv: string[], flag: string) => argv.flatMap((arg, index) => arg === flag ? [argv[index + 1]!] : []);
const build = (command: string[], platform: NodeJS.Platform, allowRo = true) =>
  buildScodeCommand(command, cwd, "low", {}, "scode", { HOME: join(root, "home"), PATH: "/usr/bin:/bin" }, allowRo, false, false, platform);

test("linux: an env-wrapped executable outside the visible roots gets an exact read-only grant at standard trust", () => {
  const argv = build(["/usr/bin/env", "HOME=/private-home", binary], "linux");
  expect(values(argv, "--allow-ro")).toEqual([binary]);
  expect(values(argv, "--allow")).not.toContain(binary);
});

test("no grant for a system executable, for the leading command, on macOS, or without scode's --allow-ro", () => {
  expect(values(build(["/usr/bin/env", "HOME=/private-home", "/bin/sh"], "linux"), "--allow-ro")).toEqual([]);
  // scode exempts the leading command itself.
  expect(values(build([binary], "linux"), "--allow-ro")).toEqual([]);
  expect(values(build(["/usr/bin/env", "HOME=/private-home", binary], "darwin"), "--allow-ro")).toEqual([]);
  const old = build(["/usr/bin/env", "HOME=/private-home", binary], "linux", false);
  expect(values(old, "--allow-ro")).toEqual([]);
  expect(values(old, "--allow")).not.toContain(binary);
});

test("linux: a caller block over the wrapped executable leaves it ungranted outside strict, and refuses under strict", () => {
  const command = ["/usr/bin/env", "HOME=/private-home", binary];
  const env = { HOME: join(root, "home"), PATH: "/usr/bin:/bin" };
  const blocked = { blockPaths: [join(root, "prefix")], callerBlockPaths: [join(root, "prefix")] };
  const argv = buildScodeCommand(command, cwd, "low", blocked, "scode", env, true, false, false, "linux");
  expect(values(argv, "--allow-ro")).toEqual([]);
  expect(() => buildScodeCommand(command, cwd, "low", { ...blocked, strict: true }, "scode", env, true, false, false, "linux")).toThrow();
});
