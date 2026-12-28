import { expect, test } from "bun:test";
import { PROBE_CWD } from "../src/output-probe.js";

// Review a27, security 1. codemux runs as the operator, outside the sandbox.
// A program it starts in a directory the sandboxed harness writes can be made
// to run what that directory names (git: core.fsmonitor, filters, hooks; Bun:
// bunfig.toml preloads). These scans keep three rules:
//
// 1. Nothing under src/ starts git.
// 2. The session's file-change scan starts nothing at all.
// 3. A captured command (a program whose output codemux reads) runs in the
//    probe directory, unless its call site is listed here with the reason
//    its working directory is the run's.

async function sources(root: string): Promise<Map<string, string[]>> {
  const files = new Map<string, string[]>();
  for await (const path of new Bun.Glob("**/*.{ts,tsx,js,mjs,cjs}").scan({ cwd: root, onlyFiles: true, dot: true })) {
    files.set(`${root}/${path}`, (await Bun.file(`${root}/${path}`).text()).split("\n"));
  }
  return files;
}
const isComment = (line: string): boolean => /^\s*(?:\/\/|\/?\*)/.test(line);
const code = (lines: string[]): { line: string; number: number }[] =>
  lines.map((line, index) => ({ line, number: index + 1 })).filter((entry) => !isComment(entry.line));

/** `git` as a program: the first word of an argv, a command string, or a looked-up name. */
const GIT_PROGRAM = new RegExp([
  "[\\[(,]\\s*[\"'`]git[\"'`]",
  "[\"'`]git\\s+(?:-|(?:add|apply|branch|checkout|clone|commit|config|diff|fetch|init|log|ls-files|remote|rev-parse|show|stash|status|worktree)\\b)",
  "\\bwhich\\(\\s*[\"'`]git[\"'`]",
  "\\/bin\\/git\\b",
].join("|"));

export function gitStarts(files: Map<string, string[]>): string[] {
  const found: string[] = [];
  for (const [file, lines] of files) {
    for (const { line, number } of code(lines)) if (GIT_PROGRAM.test(line)) found.push(`${file}:${number}: ${line.trim()}`);
  }
  return found;
}

test("the git scan recognizes the ways a file can start git", () => {
  const sample = (line: string): Map<string, string[]> => new Map([["src/x.ts", [line]]]);
  expect(gitStarts(sample('const child = spawnGuarded(["git", "-C", cwd, ...args], {'))).toHaveLength(1);
  expect(gitStarts(sample("execSync(`git status --porcelain`, { cwd });"))).toHaveLength(1);
  expect(gitStarts(sample('const git = Bun.which("git");'))).toHaveLength(1);
  expect(gitStarts(sample('run("/usr/bin/git", ["status"]);'))).toHaveLength(1);
  expect(gitStarts(sample("// the harness may run git in the same tree"))).toEqual([]);
  expect(gitStarts(sample('const SKIPPED = new Set([".git", "node_modules"]);'))).toEqual([]);
  expect(gitStarts(sample('{ name: "git repository question", pattern: /No git repo found/ },'))).toEqual([]);
});

test("nothing under src/ starts git", async () => {
  const files = await sources("src");
  expect(files.size).toBeGreaterThan(200);
  expect(gitStarts(files)).toEqual([]);
});

test("the session's file-change scan imports nothing that starts a process", async () => {
  const text = await Bun.file("src/session/overlay-files.ts").text();
  const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  expect(imports).toEqual(["node:fs", "node:fs/promises", "node:path"]);
  // From node:fs only a type; from node:fs/promises only the two calls that list and stat.
  expect(text).toContain('import type { Dirent } from "node:fs";');
  expect(text).toContain('import { lstat, readdir } from "node:fs/promises";');
  expect(text).not.toMatch(/\bBun\.|\bimport\(|require\(|readFile|createReadStream/);
});

/** Call sites of `runCapturedCommand` that name the run's working directory.
 * The harness itself is started through `runWithStderrStopRetry`
 * (src/process-stderr-retry.ts), which passes its command and options to
 * `runCapturedCommand`, so the scan reads both names. */
const RUN_DIRECTORY_COMMANDS: Readonly<Record<string, { line: RegExp; why: string }>> = {
  "src/cli-runtime.ts": { line: /runWithStderrStopRetry\(scodeCmd, \{/,
    why: "the harness itself, inside scode: the sandbox is the boundary" },
  "src/launch/direct.ts": { line: /runWithStderrStopRetry\(command, \{/,
    why: "the harness itself on a run without a sandbox: there is no boundary to cross" },
  "src/doctor-environment.ts": { line: /runCapturedCommand\(\[resolved, "--", "\/bin\/sh", "-c", "exit 0"\], \{/,
    why: "scode starting /bin/sh inside the sandbox it builds for the directory `codemux doctor` was run in" },
  "src/doctor-spend.ts": { line: /runCapturedCommand\(\[\.\.\.spendProbe\.command\(\), \.\.\.spendProbeArgv\(agent, isoDate\)\], \{/,
    why: "codemux itself, started with --no-env-file and its own --config, for the run `codemux doctor --spend` makes" },
};
const PROBE_DIRECTORY_COMMANDS: Readonly<Record<string, RegExp>> = {
  "src/output-probe.ts": /return runCapturedCommand\(command, \{/,
  "src/usage.ts": /result = await runCapturedCommand\($/,
};

test("a captured command runs in the probe directory unless its call site is listed", async () => {
  expect(PROBE_CWD).toBe("/");
  const files = await sources("src");
  const offenders: string[] = [];
  const seen = new Set<string>();
  for (const [file, lines] of files) {
    // The two definitions: the runner, and the retry that calls it with its caller's options.
    if (file === "src/process-runner.ts" || file === "src/process-stderr-retry.ts") continue;
    lines.forEach((line, index) => {
      if (isComment(line) || !/\b(?:runCapturedCommand|runWithStderrStopRetry)\(/.test(line)) return;
      const listed = RUN_DIRECTORY_COMMANDS[file]?.line ?? PROBE_DIRECTORY_COMMANDS[file];
      if (listed === undefined || !listed.test(line)) { offenders.push(`${file}:${index + 1}: ${line.trim()}`); return; }
      seen.add(file);
      if (PROBE_DIRECTORY_COMMANDS[file] === undefined) return;
      // The options that follow name the probe directory and no other.
      const options = lines.slice(index, index + 12).filter((entry) => /^\s*cwd\b/.test(entry)).map((entry) => entry.trim());
      if (options.join() !== "cwd: PROBE_CWD,") offenders.push(`${file}:${index + 1}: runs in ${options.join(" ") || "no named directory"}`);
    });
  }
  expect(offenders).toEqual([]);
  expect([...seen].sort()).toEqual([...Object.keys(RUN_DIRECTORY_COMMANDS), ...Object.keys(PROBE_DIRECTORY_COMMANDS)].sort());
});

test("no probe names a working directory of its own", async () => {
  const files = await sources("src");
  const offenders: string[] = [];
  let probes = 0;
  for (const [file, lines] of files) {
    lines.forEach((line, index) => {
      if (isComment(line) || !/\brunOutputProbe\(\[/.test(line)) return;
      probes += 1;
      // The call's options end within a few lines; none of them is a directory.
      const call = lines.slice(index, index + 5).join("\n");
      if (/\bcwd\b/.test(call)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  expect(probes).toBeGreaterThanOrEqual(5);
  expect(offenders).toEqual([]);
});
