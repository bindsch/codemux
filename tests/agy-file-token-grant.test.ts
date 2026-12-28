// agy's file token is agy's own state file, not the Keychain login store:
// every agy sandbox on the operator login is granted that one file by exact
// path, on every platform, without --sandbox-login-store (review round 3).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_FILE_TOKEN } from "../src/agy-auth.js";
import { applyAgyIsolationSandboxBlocks } from "../src/launch/agy-isolation-sandbox.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { grantsAgyFileToken } from "../src/sandbox-login-policy.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/agy-file-token-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const state = join(root, ".gemini");
const token = join(root, AGY_FILE_TOKEN);
const privateHome = join(state, ".codemux-isolation-probes", "run-synthetic");
for (const path of [join(state, "antigravity-cli"), privateHome, join(root, "Library/Keychains")]) {
  mkdirSync(path, { recursive: true });
}
writeFileSync(token, "synthetic token");

const values = (argv: string[], flag: string) => argv.filter((_, i) => argv[i - 1] === flag);
/** The isolated launch's options: real state blocked, private home re-allowed. */
function isolated(extra: SandboxOptions = {}): SandboxOptions {
  const options: SandboxOptions = { agentId: "agy", ...extra };
  applyAgyIsolationSandboxBlocks(options, { realStateRoot: state, privateHome });
  return options;
}
const build = (options: SandboxOptions, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
  buildScodeCommand(["/bin/echo", "synthetic"], undefined, "low", options, "scode",
    { HOME: root, ...env }, true, true, true, platform);

test.each(["darwin", "linux"] as const)(
  "%s: an isolated agy sandbox grants the file token alone, without the login-store opt-in", (platform) => {
    const argv = build(isolated(), platform);
    expect(argv).toContain("--no-login-store");
    expect(values(argv, "--block")).toEqual([state]);
    // The private home and the one token file: never the token's directory,
    // never the Keychain paths.
    expect(values(argv, "--allow")).toEqual([privateHome, token]);
    expect(values(argv, "--allow-ro")).toEqual([]);
    expect(argv).not.toContain(join(state, "antigravity-cli"));
    expect(argv).not.toContain(join(root, "Library/Keychains"));
  });

test.each(["darwin", "linux"] as const)(
  "%s: only untrusted trust and --sandbox-no-login-store withhold the file token; an API key does not (2.3.0)", (platform) => {
    for (const [options, env] of [
      [isolated({ trust: "untrusted" }), {}],
      [isolated({ noLoginStore: true }), {}],
      [isolated({ loginStore: true, noLoginStore: true }), {}],
      [isolated({ noLoginStore: true }), { GEMINI_API_KEY: "synthetic" }],
    ] as const) {
      expect(build(options, platform, env)).not.toContain(token);
    }
    // A key in the environment is never agy's route: the grant is the one
    // a launch without the key gets, argument for argument.
    for (const env of [{ GEMINI_API_KEY: "synthetic" }, { GOOGLE_API_KEY: "synthetic" }]) {
      expect(build(isolated(), platform, env)).toEqual(build(isolated(), platform));
      expect(values(build(isolated(), platform, env), "--allow")).toEqual([privateHome, token]);
    }
  });

test.each(["darwin", "linux"] as const)("%s: plain agy sandboxes get the same grant; other agents never do", (platform) => {
  expect(values(build({ agentId: "agy" }, platform), "--allow")).toEqual([token]);
  for (const agentId of ["claude", "zai", "codex", "kimi"] as const) {
    expect(build({ agentId }, platform)).not.toContain(token);
  }
});

test.each(["darwin", "linux"] as const)(
  "%s: a plain agy sandbox blocks a withheld token by exact path (review round 12)", (platform) => {
    for (const [options, env] of [
      [{ agentId: "agy", noLoginStore: true }, {}],
      [{ agentId: "agy", loginStore: true, noLoginStore: true }, {}],
      [{ agentId: "agy", trust: "untrusted" }, {}],
      [{ agentId: "agy", noLoginStore: true }, { GEMINI_API_KEY: "synthetic" }],
    ] as const) {
      const argv = build(options, platform, env);
      expect(values(argv, "--block")).toEqual([token]);
      expect(values(argv, "--allow")).not.toContain(token);
    }
    // A block that already covers the token is not repeated, and a granted
    // token is never blocked.
    expect(values(build(isolated({ noLoginStore: true }), platform), "--block")).toEqual([state]);
    expect(values(build({ agentId: "agy" }, platform), "--block")).toEqual([]);
    expect(values(build({ agentId: "claude", noLoginStore: true }, platform), "--block")).toEqual([]);
  });

test("a missing token is not granted and not created; the login-store opt-in keeps the grant", () => {
  const empty = join(root, "no-token");
  mkdirSync(join(empty, ".gemini/antigravity-cli"), { recursive: true });
  const argv = build({ agentId: "agy" }, "linux", { HOME: empty });
  expect(values(argv, "--allow")).toEqual([]);
  expect(values(build({ agentId: "agy", loginStore: true }, "linux"), "--allow")).toEqual([token]);
  expect(values(build({ agentId: "agy", loginStore: true }, "darwin"), "--allow"))
    .toEqual([join(root, "Library/Keychains"), token]);
});

test("a caller's own block over the token wins over the default grant and is refused with the opt-in", () => {
  for (const blocked of [token, join(state, "antigravity-cli"), state]) {
    const argv = build({ agentId: "agy", blockPaths: [blocked] }, "linux");
    expect(values(argv, "--block")).toEqual([blocked]);
    expect(values(argv, "--allow")).toEqual([]);
  }
  expect(() => build({ agentId: "agy", loginStore: true, blockPaths: [token] }, "linux")).toThrow("--sandbox-block");
});

test("the token decision does not depend on the environment: a key, kept or scrubbed, changes nothing (2.3.0)", () => {
  expect(grantsAgyFileToken({ agentId: "agy" }, {})).toBe(true);
  expect(grantsAgyFileToken({ agentId: "agy" }, { GEMINI_API_KEY: "synthetic" })).toBe(true);
  expect(grantsAgyFileToken({ agentId: "agy", scrubEnv: true }, { GEMINI_API_KEY: "synthetic" })).toBe(true);
  expect(grantsAgyFileToken({ agentId: "agy", scrubEnv: true, keepEnv: ["GEMINI_API_KEY"] },
    { GEMINI_API_KEY: "synthetic" })).toBe(true);
  expect(grantsAgyFileToken({ agentId: "claude" }, {})).toBe(false);
});

test.each(["darwin", "linux"] as const)("%s: only a regular token file is granted; a directory or a link to one refuses (review agy6)", (platform) => {
  // The allow is recursive: a directory at the token path would hand the sandbox the tree.
  const other = join(root, "not-a-file");
  const otherToken = join(other, AGY_FILE_TOKEN);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(join(other, ".gemini/antigravity-cli"), { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  const env = { HOME: other, GEMINI_API_KEY: "synthetic" };
  for (const plant of [() => mkdirSync(otherToken), () => symlinkSync(elsewhere, otherToken)]) {
    plant();
    expect(() => build({ agentId: "agy" }, platform, env)).toThrow("is not a regular file");
    expect(() => build({ agentId: "agy", loginStore: true }, platform, env)).toThrow("is not a regular file");
    // Where no grant is made there is nothing to refuse: the path is blocked instead.
    const withheld = build({ agentId: "agy", noLoginStore: true }, platform, env);
    expect(values(withheld, "--allow")).not.toContain(otherToken);
    expect(values(withheld, "--block")).toEqual([otherToken]);
    rmSync(otherToken, { recursive: true });
  }
  // A link to a regular file is followed only to an agy token file (a nested
  // home links its token to the operator's); a link to any other file is
  // refused, inside ~/.gemini or not (the grant is read-write); a dangling link
  // grants nothing; a link that loops or a parent that is a file is a
  // refusal with the path, not a raw Node error (final agy review).
  // The check canary's layout: a scratch home whose token links to another home's token.
  mkdirSync(join(elsewhere, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(elsewhere, AGY_FILE_TOKEN), "synthetic token");
  symlinkSync(join(elsewhere, AGY_FILE_TOKEN), otherToken);
  expect(values(build({ agentId: "agy" }, platform, env), "--allow")).toEqual([otherToken]);
  rmSync(otherToken);
  // A `.gemini` that is a link to a directory of another name still holds the token (final review).
  const dotfiles = join(root, "dotfiles-gemini");
  rmSync(join(other, ".gemini"), { recursive: true });
  mkdirSync(join(dotfiles, "antigravity-cli"), { recursive: true });
  writeFileSync(join(dotfiles, "antigravity-cli/antigravity-oauth-token"), "synthetic token");
  symlinkSync(dotfiles, join(other, ".gemini"));
  expect(values(build({ agentId: "agy" }, platform, env), "--allow")).toEqual([otherToken]);
  rmSync(join(other, ".gemini"));
  rmSync(dotfiles, { recursive: true });
  mkdirSync(join(other, ".gemini/antigravity-cli"), { recursive: true });
  for (const target of [join(elsewhere, "real-token"), join(other, ".gemini/settings.json")]) {
    writeFileSync(target, "synthetic other file");
    symlinkSync(target, otherToken);
    expect(() => build({ agentId: "agy" }, platform, env)).toThrow("which is not an agy token file");
    rmSync(otherToken);
  }
  symlinkSync(otherToken, otherToken);
  expect(() => build({ agentId: "agy" }, platform, env)).toThrow(/ELOOP/);
  expect(() => build({ agentId: "agy", loginStore: true }, platform, env)).toThrow(/ELOOP/);
  rmSync(otherToken);
  rmSync(join(other, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(other, ".gemini/antigravity-cli"), "a file where the directory belongs");
  expect(() => build({ agentId: "agy" }, platform, env)).toThrow(/ENOTDIR/);
  expect(() => build({ agentId: "agy", loginStore: true }, platform, env)).toThrow(/ENOTDIR/);
  rmSync(join(other, ".gemini/antigravity-cli"));
  mkdirSync(join(other, ".gemini/antigravity-cli"));
  symlinkSync(join(elsewhere, "missing"), otherToken);
  expect(values(build({ agentId: "agy" }, platform, env), "--allow")).toEqual([]);
  rmSync(other, { recursive: true });
  rmSync(elsewhere, { recursive: true });
});
