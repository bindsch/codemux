/**
 * Review a32, the minor findings outside the process runner: the parity
 * ledger generator, the number-keeping JSON parser, the quota gate's
 * warning for a used-only window, agy's served-model check, and the Qwen
 * session-home sentences of the docs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAgyServedModel } from "../src/adapters/agy-provider.js";
import { agyModelMismatch } from "../src/agy-served-model.js";
import { parseJsonKeepingNumbers, stringifyKeepingNumbers } from "../src/json-numbers.js";
import { gateOutcomeOnResult } from "../src/quota-gate.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { agyModelRequestBytes, writeAgyConversation } from "./helpers/agy-conversation.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-a32-minors-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const repo = join(import.meta.dir, "..");

describe("scripts/gen-parity-unclassified.ts", () => {
  // A copy of the script beside a ledger of the test's own: the repository's ledger is never written.
  const stage = (ledger: string | null): { dir: string; ledger: string } => {
    const dir = mkdtempSync(join(root, "ledger-"));
    mkdirSync(join(dir, "scripts"));
    for (const name of ["src", "tests", "node_modules", "package.json", "tsconfig.json"]) symlinkSync(join(repo, name), join(dir, name));
    cpSync(join(repo, "scripts", "gen-parity-unclassified.ts"), join(dir, "scripts", "gen-parity-unclassified.ts"));
    if (ledger !== null) writeFileSync(join(dir, "PARITY-UNCLASSIFIED.json"), ledger);
    return { dir, ledger: join(dir, "PARITY-UNCLASSIFIED.json") };
  };
  const run = (dir: string) => Bun.spawnSync([process.execPath, join(dir, "scripts", "gen-parity-unclassified.ts")], { cwd: dir, stdout: "pipe", stderr: "pipe" });

  test("a ledger that does not parse is left as it is, and the script fails", () => {
    const conflicted = '{\n<<<<<<< ours\n  "open": [{ "id": "kept-by-hand" }],\n=======\n  "open": [],\n>>>>>>> theirs\n  "refusals": []\n}\n';
    for (const broken of [conflicted, '{ "refusals": [], "open": "not a list" }\n', "[]\n"]) {
      const staged = stage(broken);
      const result = run(staged.dir);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("is not a readable ledger");
      expect(readFileSync(staged.ledger, "utf8")).toBe(broken);
    }
  });

  test("a missing ledger is the first run, and a readable one keeps its open items", () => {
    const first = stage(null);
    expect(run(first.dir).exitCode).toBe(0);
    expect((JSON.parse(readFileSync(first.ledger, "utf8")) as { open: unknown[] }).open).toEqual([]);
    const kept = stage(`${JSON.stringify({ refusals: [], open: [{ id: "kept-by-hand" }] })}\n`);
    expect(run(kept.dir).exitCode).toBe(0);
    expect((JSON.parse(readFileSync(kept.ledger, "utf8")) as { open: unknown[] }).open).toEqual([{ id: "kept-by-hand" }]);
  });
});

describe("the number-keeping JSON parser", () => {
  // The mark the parser used was a fixed string that begins with U+E000.
  const OLD_MARK = "codemux-number:";

  test("a string that spells the old mark with escapes stays a string", () => {
    const escaped = `"\\ue000codemux\\u002dnumber:7"`;
    const body = `{"note":${escaped},"seed":12345678901234567890}`;
    const parsed = parseJsonKeepingNumbers(body) as { note: unknown; seed: unknown };
    expect(parsed.note).toBe(`${OLD_MARK}7`);
    expect(JSON.parse(stringifyKeepingNumbers(parsed)).note).toBe(`${OLD_MARK}7`);
    expect(stringifyKeepingNumbers(parsed)).toContain('"seed":12345678901234567890');
  });

  test("a body that holds the old mark as plain text still keeps its large numbers", () => {
    const body = `{"note":${JSON.stringify(`${OLD_MARK}7`)},"seed":12345678901234567890}`;
    const parsed = parseJsonKeepingNumbers(body) as { note: unknown };
    expect(parsed.note).toBe(`${OLD_MARK}7`);
    const written = stringifyKeepingNumbers(parsed);
    expect(written).toContain('"seed":12345678901234567890');
    expect((JSON.parse(written) as { note: unknown }).note).toBe(`${OLD_MARK}7`);
  });
});

describe("the quota gate and a window that reports only a used percent", () => {
  const policy = { minRemainingPercent: 10, weeklyWarnUsedPercent: 80 } as never;
  const result = (windows: unknown[]) => ({ client: "claude", status: "ok", windows, credits: null, message: null }) as never;

  test("a primary window at 100% used warns by name and does not refuse", () => {
    const outcome = gateOutcomeOnResult("claude", result([{ kind: "primary", usedPercent: 100, remainingPercent: null, resetsAt: null }]), policy);
    // The documented rule: the ceiling refuses only on a reported remaining percent (docs/quota.md).
    expect(outcome.refusal).toBeNull();
    expect(outcome.notes.join("\n")).toContain("claude primary window is 100% used and reports no remaining percent");
  });

  test("the warning is also printed when another window reports a remaining percent", () => {
    const outcome = gateOutcomeOnResult("claude", result([
      { kind: "primary", usedPercent: 97, remainingPercent: null, resetsAt: null },
      { kind: "tertiary", usedPercent: 10, remainingPercent: 90, resetsAt: null },
    ]), policy);
    expect(outcome.refusal).toBeNull();
    expect(outcome.notes.join("\n")).toContain("primary window is 97% used and reports no remaining percent");
  });

  test("a used-only window inside the ceiling, or an MCP window, adds no such warning", () => {
    const outcome = gateOutcomeOnResult("claude", result([
      { kind: "primary", usedPercent: 50, remainingPercent: null, resetsAt: null },
      { kind: "mcp-tools", usedPercent: 100, remainingPercent: null, resetsAt: null },
    ]), policy);
    expect(outcome.notes.join("\n")).not.toContain("and reports no remaining percent");
  });
});

describe("agy's served-model check", () => {
  test("a served name that extends the request with a word is another model", () => {
    expect(agyModelMismatch("gemini-2.5-flash", "gemini-2.5-flash-lite")).toBe(true);
    expect(agyModelMismatch("gemini-4-neon", "gemini-4-neon-mini")).toBe(true);
    // A release of the requested name still matches, and so does the effort suffix on the request side.
    for (const served of ["gemini-2.5-flash-001", "gemini-2.5-flash-preview-05-20", "gemini-2.5-flash-2026-08-06", "gemini-2.5-flash-latest"]) {
      expect(agyModelMismatch("gemini-2.5-flash", served), served).toBe(false);
    }
    expect(agyModelMismatch("gemini-4-neon-high", "gemini-4-neon")).toBe(false);
  });

  test("an override run whose model comes from the override itself is still compared", () => {
    const id = "5e14ec83-a7a4-4bfc-b3fc-a0c1d2e3f405";
    const home = join(root, "agy-home"), conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    writeAgyConversation(join(conversations, `${id}.db`), [agyModelRequestBytes([], [], "gemini-4-carbon")]);
    const stream = JSON.stringify({ event: "init", conversation_id: id });
    const result: RunResult = { stdout: "", stderr: "", exitCode: 0, success: true };
    const request: RunRequest = { agent: "agy", prompt: "x" }; // no -m: the override names the model
    const warned = withAgyServedModel(result, stream, request, [home], true, "gemini-4-neon");
    expect(warned.stderr).toContain("the provider override's endpoint named gemini-4-carbon as the served model, not the requested model gemini-4-neon");
    expect(withAgyServedModel(result, stream, request, [home], true, "gemini-4-carbon").stderr).toBe("");
    // The adapter passes the override's model when the request names none.
    expect(readFileSync(join(repo, "src", "adapters", "agy.ts"), "utf8")).toContain("homes, override, request.model ?? provider?.model)");
  });
});

test("docs: a Qwen session has a session-keyed home under the strict sandbox, and none for --hermetic alone", () => {
  for (const file of ["isolation.md", "cli.md", "architecture.md", "sessions.md", "session-protocol.md"]) {
    const text = readFileSync(join(repo, "docs", file), "utf8").replace(/\s+/g, " ");
    // The unqualified sentence said a strict Qwen session keeps no home, against src/qwen-strict-home.ts.
    expect(text, file).not.toMatch(/Qwen keeps no session-keyed home(?! for `--hermetic` alone)/);
  }
  const isolation = readFileSync(join(repo, "docs", "isolation.md"), "utf8");
  expect(isolation.match(/Qwen keeps no session-keyed home for `--hermetic` alone/g)?.length).toBe(3);
  expect(isolation).toContain("strict-sessions/<session id>");
});
