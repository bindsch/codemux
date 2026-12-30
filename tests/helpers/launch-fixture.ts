// A fake machine for launch checks: every harness, scode, and usagemux are
// scripts in a private directory, so a real `codemux run` starts an "agent"
// without a login, a network, or a request. Used by the process-count test
// and by the release gate (scripts/check-launch.ts).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAdapter } from "../../src/adapters/index.js";
import { HARNESS_CONTRACTS } from "../../src/harness-contracts.js";
import type { AgentId } from "../../src/types.js";

export interface LaunchFixture {
  env: Record<string, string>;
  /** The programs of this fixture that ran, in order: `<name> <arguments>`. */
  ran(): string[];
  cwd: string;
  cleanup(): void;
}

/** scode's constants as its own script has them, so codemux reads them. */
const scode = (log: string): string => `#!/bin/bash -p
readonly PROGRAM_NAME="scode"
readonly PROGRAM_VERSION="0.7.3"
echo "scode $1" >> "${log}"
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`;

/** What each usagemux does: answer, never answer, fail, or not exist. */
export const USAGEMUX = { answers: "exit 0", hangs: "exec /bin/sleep 300", fails: "exit 1", missing: null } as const;

export interface LaunchFixtureOptions {
  usagemux?: keyof typeof USAGEMUX;
  /** What the harness says its version is; the audited one by default. */
  version?: string;
  /** Seconds before the version command answers. */
  versionSeconds?: number;
  /** scode is a wrapper that has to be run for its answers, and takes 25 s
   * for this one. */
  slowScode?: "--version" | "--help";
  /** Seconds the agent works after it has read its prompt. */
  agentSeconds?: number;
  /** The agent works, after it has read its prompt, until this file exists.
   * It also ends when the file's directory is gone, and after 15 minutes, so
   * that a check that was stopped leaves no agent behind. It waits as one
   * process: hundreds of agents wait at once, and a small Mac allows about
   * 1,300 processes for a user. */
  agentUntil?: string;
}

export function launchFixture(agent: AgentId, options: LaunchFixtureOptions = {}): LaunchFixture {
  const usagemux = options.usagemux ?? "answers";
  const root = mkdtempSync(join(tmpdir(), "codemux-launch-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const cwd = join(root, "work");
  const log = join(root, "log");
  for (const dir of [bin, home, cwd]) mkdirSync(dir);
  const program = (name: string, text: string): void => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  };
  symlinkSync(process.execPath, join(bin, "bun"));
  program("scode", options.slowScode === undefined ? scode(log) : `#!/bin/sh
echo "scode $1" >> "${log}"
[ "$1" = "${options.slowScode}" ] && /bin/sleep 25
case "$1" in --version) echo "scode 0.7.3"; exit 0 ;; --help) printf '  --keep-env\\n  SCODE_ACCOUNT_FILE\\n  SCODE_ACCOUNT_ID\\n'; exit 0 ;; esac
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`);
  const name = getAdapter(agent).binaryName;
  const version = options.version ?? HARNESS_CONTRACTS[agent]?.maxAudited ?? "1.0.0";
  const contract = HARNESS_CONTRACTS[agent];
  // The spelling the contract reads: a bare version, or one of the names before it.
  const answer = [version, ...[name, agent, `${agent}-cli`, `${agent}-chat`, "OpenHands CLI", "Copilot binary version:"].map((prefix) => `${prefix} ${version}`)]
    .find((line) => contract === undefined || new RegExp(contract.pattern.source, contract.pattern.flags).exec(line)?.[1] === version) ?? version;
  program(name, `#!/bin/sh
echo "${name} $*" >> "${log}"
case "$*" in *version*) ${options.versionSeconds === undefined ? "" : `/bin/sleep ${options.versionSeconds}; `}printf '${answer}\\n'; exit 0 ;; esac
read -r _ || :
: > "${join(cwd, "started")}"
echo "agent" >> "${log}"
${options.agentSeconds === undefined ? "" : `exec /bin/sleep ${options.agentSeconds}`}
${options.agentUntil === undefined ? "" : `exec /usr/bin/perl -e 'for (1 .. 900) { last if -e $ARGV[0] || !-d $ARGV[1]; sleep 1 } print "OK\\n"' "${options.agentUntil}" "${dirname(options.agentUntil)}"`}
echo OK
`);
  if (USAGEMUX[usagemux] !== null) program("usagemux", `#!/bin/sh\necho usagemux >> "${log}"\n${USAGEMUX[usagemux]}\n`);
  return {
    env: {
      PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: tmpdir(), CODEMUX_CALL_LOG: join(root, "state", "calls.jsonl"),
      GEMINI_API_KEY: "synthetic", ZAI_API_KEY: "synthetic", Z_AI_API_KEY: "synthetic",
    },
    ran: () => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [],
    cwd,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const CODEMUX = join(import.meta.dir, "../../bin/codemux");
export const runArguments = (agent: AgentId, sandboxed: boolean): string[] =>
  ["run", "-a", agent, ...(sandboxed ? ["-s", "--auto", "read-only"] : ["--no-sandbox", "--auto", "high"]), "-p", "say ok"];
