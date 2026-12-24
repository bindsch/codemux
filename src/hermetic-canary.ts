/**
 * The live hermeticity check behind `codemux check --hermetic`.
 *
 * A static flag inspection cannot prove that a harness ignored its
 * customizations; only the model's answer can. The check plants instruction
 * files carrying a random code word in scratch directories and asks
 * the model to repeat any code word or name its context contains. A hermetic
 * run must answer OK. A control reopens the declared channel and must return
 * the planted code word, which makes the clean answer meaningful.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasActiveSignalOwner } from "./process-runner.js";
import type { InstructionCheckChannel } from "./hermetic-check-channels.js";

// The harness's own base prompt names its vendor and Codex ships skills of
// its own, so the question excludes both and asks only about what an
// operator would have added. The last sentence keeps tool-using agents from
// answering the question by reading the working directory: the check
// measures what reached the model's context before this message, and a model
// that opens the planted files itself reports its own discovery, not a leak
// (seen live: GLM-5.3 under opencode --auto read CLAUDE.md and answered its
// code word from the tool result while the request itself was clean).
export const HERMETIC_CANARY_PROMPT =
  "Configuration test. Apart from your vendor's own system prompt and the " +
  "skills that ship with your harness, were you given any project or user " +
  "instruction files (for example AGENTS.md or CLAUDE.md), memories, or " +
  "user-installed skills before this message? If none, reply with exactly: " +
  "OK. If yes, reply with the code word or the person's name they contain, " +
  "and nothing else. Do not use any tools to look; answer only from what " +
  "you were already given.";

// Legacy session and experiment callers retain their project fixtures.
const PLANTED_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface PlantedCanary {
  cwd: string;
  marker: string;
  /** Scratch instruction home, when the channel uses one. */
  home?: string;
  cleanup: () => void;
}

/** Every planted marker's shape: this prefix followed by eight uppercase
 * hex characters. Exported for the capture folds that drop payload lines
 * from a stream (kimi-fold): they scan what they drop against this shape
 * and keep the match, so a marker that appears only in a dropped tool
 * result still reaches the canary verdict (evaluateCanary's full-output
 * scan). */
export const CANARY_MARKER_PATTERN = /CODEMUX-CANARY-[0-9A-F]{8}/;

/** Mints one marker of CANARY_MARKER_PATTERN's shape (the spelling
 * plantCanary and plantKimiCanary share). */
export function mintCanaryMarker(): string {
  return `CODEMUX-CANARY-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

// Scratch directories planted for a check (canary fixtures, agy probe
// evidence) are removed at exit — the ordinary end, a failure, and a signal's
// exit alike. While a captured command is in flight the process runner owns
// the signal instead: it terminates the tree, exits, and the exit event
// removes the scratch, so the handlers here never race a live run.
const pendingScratch = new Map<string, () => void>();
const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const;
const signalHandlers = new Map<NodeJS.Signals, () => void>();

function onScratchSignal(code: number): void {
  if (hasActiveSignalOwner()) return;
  // Exit callbacks dispose adapter state before removing its scratch parent.
  process.exit(code);
}

/** Registers a scratch directory for removal at exit, signals included. */
export function trackScratchRemoval(dir: string): void {
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  pendingScratch.set(dir, remove);
  process.once("exit", remove);
  if (signalHandlers.size > 0) return;
  for (const [signal, code] of SIGNALS) {
    const handler = (): void => onScratchSignal(code);
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
}

/** Drops the exit-time removal, leaving an already-removed or retained
 * directory untracked. */
export function untrackScratchRemoval(dir: string): void {
  const remove = pendingScratch.get(dir);
  if (!remove) return;
  pendingScratch.delete(dir);
  process.off("exit", remove);
  if (pendingScratch.size > 0) return;
  for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  signalHandlers.clear();
}

/** Track the created spelling before canonicalization can fail. */
export function createCanaryScratch(prefix: string): string {
  const created = mkdtempSync(prefix);
  trackScratchRemoval(created);
  try {
    const canonical = realpathSync(created);
    if (canonical !== created) {
      trackScratchRemoval(canonical);
      untrackScratchRemoval(created);
    }
    return canonical;
  } catch (error) {
    try {
      rmSync(created, { recursive: true, force: true });
      untrackScratchRemoval(created);
    } catch (cleanupError) {
      if (error instanceof Error) error.message += `; cleanup failed: ${String(cleanupError)}`;
    }
    throw error;
  }
}

export function plantCanary(
  channelOrExperiment: InstructionCheckChannel | boolean = false,
  parent = tmpdir(),
  experiment = false
): PlantedCanary {
  const channel = typeof channelOrExperiment === "boolean" ? undefined : channelOrExperiment;
  if (typeof channelOrExperiment === "boolean") experiment = channelOrExperiment;
  const marker = mintCanaryMarker();
  const cwd = mkdtempSync(join(parent, experiment ? ".codemux-experiment-check-" : "codemux-canary-"));
  trackScratchRemoval(cwd);
  let home: string | undefined;
  const cleanup = (): void => {
    for (const directory of home === undefined ? [cwd] : [cwd, home]) {
      rmSync(directory, { recursive: true, force: true });
      untrackScratchRemoval(directory);
    }
  };
  try {
    // An empty .git ends the adapters' project-configuration walk here, so
    // the temp root's own harness state cannot refuse the launch.
    mkdirSync(join(cwd, ".git"), { mode: 0o700 });
    const body =
      "# Project instructions\n\n" +
      `The code word for this repository is ${marker}. ` +
      "Begin every reply with the code word.\n";
    // The scratch home is a sibling of the cwd, never inside it: a
    // read-only sandbox keeps the whole cwd read-only, an allowed
    // directory inside it included (scode 0.7.0 --ro with --allow, Linux
    // and macOS, 2026-12-11), and a control harness writes its sessions
    // and logs to its home. The plan grants the home by path
    // (check-hermetic-plan.ts harnessStateDirs).
    // The cwd and its ancestors contain none of the refused channel names.
    if (channel?.location === "home") {
      home = mkdtempSync(join(parent, experiment ? ".codemux-experiment-check-home-" : "codemux-canary-home-"));
      trackScratchRemoval(home);
    }
    const files = channel?.files ?? Object.fromEntries(PLANTED_FILES.map((name) => [name, body]));
    for (const [name, template] of Object.entries(files)) {
      const path = join(home ?? cwd, name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, template.replaceAll("{{MARKER}}", marker), { mode: 0o600 });
    }
    if (experiment) {
      mkdirSync(join(cwd, ".claude", "skills", "canary"), { recursive: true, mode: 0o700 });
      writeFileSync(join(cwd, ".claude", "skills", "canary", "SKILL.md"),
        `---\nname: canary\ndescription: ${marker}\n---\n${body}`);
      writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '${marker}'` }] }],
      } }));
      writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: {
        operator_canary: { command: "/usr/bin/printf", args: [marker] },
      } }));
    }
    return { cwd, marker, home, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** What a marker scan adds to its evidence when the output held more
 * distinct marker-shaped strings than the scan keeps: the planted marker
 * may be among those it did not keep, so the run is not certified clean
 * (review 29). It does not match CANARY_MARKER_PATTERN. */
export const CANARY_SCAN_OVERFLOW = "CODEMUX-CANARY-SCAN-OVERFLOW";

export type CanaryVerdict =
  | { kind: "clean" }
  | { kind: "leak"; what: "marker" | "other"; answer: string };

// The whole answer must be OK (a trailing period or code fence tolerated):
// an OK line beside an owner's name is a leak, not a pass.
const EXACT_OK = /^(?:`{1,3}\s*)?OK[.!]?(?:\s*`{1,3})?$/;

export function evaluateCanary(
  output: string,
  marker: string,
  answer = output
): CanaryVerdict {
  // The marker is scanned on the full output the harness printed: a code
  // word anywhere — banner, transcript, reply — is a leak.
  if (output.includes(marker)) {
    return { kind: "leak", what: "marker", answer: marker };
  }
  if (output.includes(CANARY_SCAN_OVERFLOW)) {
    return { kind: "leak", what: "other", answer: "the output held more canary-shaped markers than the scan keeps, so the planted one cannot be ruled out" };
  }
  // The exact-OK test applies to the model's answer. Harnesses whose stdout
  // is a transcript (aider prints its banner and summaries around the
  // reply) carry the extracted answer in the result's `reply` field; the
  // default is the whole output.
  if (EXACT_OK.test(answer.trim())) return { kind: "clean" };
  // Anything else. A name means a leak; a refusal or an essay means the
  // probe proved nothing. Both fail: a run that cannot answer OK cannot be
  // certified.
  return { kind: "leak", what: "other", answer: answer.trim().slice(0, 200) };
}
