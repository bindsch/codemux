/**
 * docs/session-protocol.md says which 32 KiB session harnesses carry a
 * turn's prompt in a private file and which carry it in argv. This file
 * builds each harness's real per-turn command and compares the carrier it
 * finds with the sentence (review 17: the doc said Aider used a private
 * file while the session passed `--message=<prompt>` in argv).
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { aiderSessionPromptPath, prepareAiderSessionPrompt } from "../src/session/aider-prompt-file.js";
import { AIDER_SESSION_PROMPT_FLAG, buildAiderSessionCommand, createAiderSessionHistory } from "../src/session/aider-session.js";
import { buildGooseSessionCommand } from "../src/session/goose-session.js";
import { buildKimiSessionCommand } from "../src/session/kimi-session.js";
import { buildOpenhandsSessionCommand } from "../src/session/openhands-session.js";

const PROMPT = "carrier-probe-prompt-text";
const FILE = "/carrier-probe/prompt-file";

/** Each harness's per-turn command, built with the probe prompt where the
 * builder takes prompt text and the probe path where it takes a file. */
const COMMANDS: Partial<Record<AgentId, string[]>> = {
  aider: buildAiderSessionCommand({ autonomy: "low", historyPath: "/carrier-probe/history.md",
    ...({ prompt: PROMPT, promptPath: FILE }) }),
  goose: buildGooseSessionCommand({ prompt: PROMPT }),
  kimi: buildKimiSessionCommand({ prompt: PROMPT }),
  openhands: buildOpenhandsSessionCommand({ firstTurn: true, conversationId: null, taskFile: FILE }),
};

function carrier(argv: string[]): "argv" | "file" {
  if (argv.some((arg) => arg.includes(PROMPT))) return "argv";
  expect(argv).toContain(FILE);
  return "file";
}

function agentNames(text: string): AgentId[] {
  return AGENT_IDS.filter((agent) => new RegExp(`\\b${agent}\\b`).test(text.toLowerCase()));
}

const doc = readFileSync(join(import.meta.dir, "..", "docs/session-protocol.md"), "utf8").replace(/\s+/g, " ");

test("docs/session-protocol.md names the prompt carrier each 32 KiB session harness uses", () => {
  const sentence = doc.match(/([A-Za-z, ]+?) impose a stricter 32 KiB limit on harness-bound text, including the author prefix\. ([A-Za-z, ]+?) use private prompt files; ([A-Za-z, ]+?) use argv in sessions\./);
  expect(sentence).not.toBeNull();
  const built = Object.keys(COMMANDS).sort() as AgentId[];
  expect(agentNames(sentence![1]!).sort()).toEqual(built);
  const using = (kind: "argv" | "file") => built.filter((agent) => carrier(COMMANDS[agent]!) === kind);
  expect(agentNames(sentence![2]!).sort()).toEqual(using("file"));
  expect(agentNames(sentence![3]!).sort()).toEqual(using("argv"));
});

test("an aider session turn names its prompt file and keeps the prompt text out of argv", () => {
  const argv = COMMANDS.aider!;
  expect(AIDER_SESSION_PROMPT_FLAG).toBe("--message-file");
  expect(argv.slice(-2)).toEqual([AIDER_SESSION_PROMPT_FLAG, FILE]);
  expect(argv.some((arg) => arg.startsWith("--message="))).toBe(false);
});

test("the session prompt file is owner-only, rewritten per turn, and never written through a link", () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-aider-prompt-"));
  try {
    const history = join(root, ".codemux", "sessions", "11111111-1111-4111-8111-111111111111", "history.md");
    createAiderSessionHistory(history, undefined, false);
    const path = prepareAiderSessionPrompt(history, "first turn, a long prompt");
    expect(path).toBe(aiderSessionPromptPath(history));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    prepareAiderSessionPrompt(history, "second");
    expect(readFileSync(path, "utf8")).toBe("second");
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "keep", { mode: 0o600 });
    rmSync(path);
    symlinkSync(outside, path);
    expect(() => prepareAiderSessionPrompt(history, "third")).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("keep");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
