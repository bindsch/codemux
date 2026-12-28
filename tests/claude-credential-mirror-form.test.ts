import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyClaudeCredentialMirror, isClaudeCredentialMirror } from "../src/claude-credential-mirror.js";

// The copy is made off macOS only; the platform argument runs that code on
// every platform. The withdrawal of a copy relies on its form.
test("a copy has the form isClaudeCredentialMirror recognizes, and the operator's file does not", () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-claude-copy-"));
  try {
    const source = join(root, "operator.json"), config = join(root, "config");
    const operator = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" }, mcpOAuth: { other: "synthetic" } });
    writeFileSync(source, operator, { mode: 0o600 });
    mkdirSync(config, { mode: 0o700 });
    copyClaudeCredentialMirror(config, source, undefined, "linux");
    const copy = readFileSync(join(config, ".credentials.json"), "utf8");
    expect(copy).not.toContain("synthetic-refresh");
    expect(copy).not.toContain("mcpOAuth");
    expect(isClaudeCredentialMirror(copy)).toBe(true);
    expect(isClaudeCredentialMirror(operator)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe(operator);
    // A source that is gone takes the copy with it.
    copyClaudeCredentialMirror(config, join(root, "missing.json"), undefined, "linux");
    expect(existsSync(join(config, ".credentials.json"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("text of another form is not taken for a copy", () => {
  for (const text of ["", "{", "null", "7", "[]", "{}", '{"claudeAiOauth":null}', '{"claudeAiOauth":{}}',
    '{"claudeAiOauth":{"refreshToken":"synthetic"}}', '{"claudeAiOauth":{"refreshToken":""},"mcpOAuth":{}}']) {
    expect(isClaudeCredentialMirror(text), text).toBe(false);
  }
});
