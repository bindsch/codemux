import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { runSessionCommand } from "./helpers/session-command.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/strict-cli-refusals-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home"), cwd = join(root, "project"), redirected = join(root, "redirected");
mkdirSync(home); mkdirSync(cwd); mkdirSync(join(cwd, ".git")); mkdirSync(redirected);
symlinkSync(cwd, join(redirected, "opencode"));
const alias = join(root, "root-alias"); symlinkSync("/", alias);
const env = { HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
  XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, "data") };
// A strict OpenCode launch names its own cache and state, inside the data
// directory (src/opencode-strict-runtime.ts); those are the granted paths.
const strictDir = join(home, "data/opencode/.codemux-strict");
const strictGrants = [join(strictDir, ".local/state/opencode"), join(strictDir, ".cache/opencode")];
interface Case { name: string; message: string; env?: Record<string, string>; flags?: string[] }
const cases: Case[] = [
  { name: "relative state", message: "absolute path", env: { XDG_STATE_HOME: "relative" } },
  { name: "state below a file", message: "ENOTDIR", env: { XDG_STATE_HOME: "/dev/null" } },
  { name: "ancestor caller block", message: "covers the launch's own harness state", flags: ["--sandbox-block", join(strictDir, ".cache")] },
  { name: "descendant caller block", message: "sits inside the launch's own harness state", flags: ["--sandbox-block", join(strictDir, ".cache/opencode/child")] },
];
// Review 20: the operator's cache and state roots are never granted, so a
// root that once had to be refused (the filesystem root, HOME, a link to
// the project) is not used at all. The launch previews with its own two
// grants and nothing else writable.
const unused: Omit<Case, "message">[] = [
  { name: "root state", env: { XDG_STATE_HOME: "/" } },
  { name: "root cache alias", env: { XDG_CACHE_HOME: alias } },
  { name: "HOME grant", env: { HOME: join(root, "opencode"), XDG_STATE_HOME: root } },
  { name: "redirected state", env: { XDG_STATE_HOME: redirected } },
  { name: "caller block over the operator's cache", flags: ["--sandbox-block", join(home, "cache")] },
];
const binaries = { opencode: 'case "$1" in --version) echo 1.19.5; exit 0;; esac\nexit 99', scode: "exit 99" };
async function preview(mode: "run" | "session" | "tui" | "check", entry: Omit<Case, "message">) {
  const flags = ["-a", "opencode", "--sandbox-strict", "--print-sandbox", "--cwd", cwd, ...(entry.flags ?? [])];
  const environment = { ...env, ...entry.env };
  const fake = createFakeBinaryEnv(binaries);
  try {
    return mode === "session" ? await runSessionCommand(flags, binaries, { env: environment })
      : await runCli([mode, ...flags, ...(mode === "run" ? ["-p", "unused preview"] : [])], { ...fake.env, ...environment });
  } finally { fake.cleanup(); }
}
for (const mode of ["run", "session", "tui", "check"] as const) {
  test.each(cases)(`${mode} reports $name as exit 64`, async (entry) => {
    const result = await preview(mode, entry);
    expect(result.exitCode, result.stderr).toBe(64);
    expect(result.stderr).toContain(entry.message);
    expect(result.stdout).not.toContain("--allow");
  });

  test.each(unused)(`${mode} does not use $name: only the strict cache and state are writable`, async (entry) => {
    const result = await preview(mode, entry);
    expect(result.exitCode, result.stderr).toBe(0);
    const argv = result.stdout.trimEnd().split("\n");
    const policy = argv.slice(0, argv.indexOf("--"));
    expect(policy.flatMap((value, index) => value === "--allow" ? [policy[index + 1]!] : [])).toEqual(strictGrants);
    expect(argv.slice(argv.indexOf("--"))).toContain(`XDG_CACHE_HOME=${join(strictDir, ".cache")}`);
    expect(argv.slice(argv.indexOf("--"))).toContain(`XDG_STATE_HOME=${join(strictDir, ".local/state")}`);
  });
}
