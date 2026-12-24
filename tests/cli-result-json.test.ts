import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import {
  CLAUDE_ENVELOPE,
  CODEX_EVENTS,
  claudeVersionPreamble,
  codexVersionPreamble,
} from "./helpers/cli-result-envelopes.js";

// End-to-end --result-json runs against fake harnesses that print the exact
// shapes pinned in tests/result-envelope.test.ts: the claude family's single
// JSON envelope and codex's JSONL event stream.

describe("CLI - result envelopes", () => {
  test("claude --result-json returns the harness envelope plus the codemux block", async () => {
    const fake = createFakeBinaryEnv({
      claude: `${claudeVersionPreamble}cat >/dev/null; printf '%s\\n' '${CLAUDE_ENVELOPE}'`,
    });
    try {
      const { stdout, exitCode } = await runCli(
        [
          "run", "-a", "claude", "--no-sandbox", "--auto", "high",
          "--result-json", "-p", "test",
        ],
        fake.env
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      // The harness's own shape is intact...
      expect(envelope.type).toBe("result");
      expect(envelope.result).toBe("OK");
      expect(envelope.usage.input_tokens).toBe(24114);
      // ...and the codemux block is attached.
      expect(envelope.codemux).toEqual({
        agent: "claude",
        model: "claude-opus-5",
        served_model: "claude-opus-5",
        model_alias: null,
        usage: {
          input_tokens: 24114,
          output_tokens: 98,
          cached_input_tokens: 320,
          total_tokens: 24532,
          cost_usd: 0.12735,
        },
        session_id: "8f14e45f-ea75-4c8f-9d0b-4bba9c9b1b1b",
        recording: null,
        failure_code: null,
        final_message: "OK",
        truncated: false,
        labels: null,
      });
    } finally {
      fake.cleanup();
    }
  });

  test("codex --result-json returns the final message plus the codemux block", async () => {
    const fake = createFakeBinaryEnv({
      codex: `${codexVersionPreamble}cat >/dev/null; printf '%s\\n' '${CODEX_EVENTS}'`,
    });
    try {
      const { stdout, exitCode } = await runCli(
        [
          "run", "-a", "codex", "--no-sandbox", "--auto", "high",
          "--result-json", "-p", "test",
        ],
        fake.env
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      expect(envelope.result).toBe("the reply");
      expect(envelope.codemux).toEqual({
        agent: "codex",
        model: null,
        served_model: null,
        model_alias: null,
        usage: {
          input_tokens: 200,
          output_tokens: 50,
          cached_input_tokens: 800,
          total_tokens: 1050,
          cost_usd: null,
          // The run is behind the default-route meter, and the fake harness sent it no model request.
          cost_estimate_usd: null, cost_source: "provider-meter", cost_estimate_reason: "no-model-request",
        },
        // Every run launches with --ephemeral: the stream names a thread id,
        // but no later run can resume it, so the block does not offer it as
        // a session.
        session_id: "0192b8d4-4d4f-7c4a-9d0e-6f5a4b3c2d1e",
        recording: null,
        failure_code: null,
        labels: null,
        final_message: "the reply",
        truncated: false,
      });
    } finally {
      fake.cleanup();
    }
  });

  test("a codex plan-only turn reports the recorded final message as the result", async () => {
    // The round-5 edges finding, envelope path: the turn completed with no
    // agent_message (the JSONL mapper drops the Plan item), and the file the
    // launch named with --output-last-message carries the message codex
    // itself recorded. Exit 0, the Plan as result, the note on stderr.
    const events = [
      '{"type":"thread.started","thread_id":"0192b8d4-4d4f-7c4a-9d0e-6f5a4b3c2d1e"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"thinking"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":600,' +
        '"cache_write_input_tokens":200,"output_tokens":50}}',
    ].join("\n");
    const fake = createFakeBinaryEnv({
      codex:
        `${codexVersionPreamble}` +
        "while [ $# -gt 0 ]; do\n" +
        "  if [ \"$1\" = --output-last-message ]; then\n" +
        "    mkdir -p \"$(dirname \"$2\")\"; printf '1. Inspect the tree.\\n2. Plan the change.\\n' > \"$2\"; shift 2; continue\n" +
        "  fi\n" +
        "  shift\n" +
        "done\n" +
        `cat >/dev/null; printf '%s\\n' '${events}'`,
    });
    try {
      const { stdout, stderr, exitCode } = await runCli(
        [
          "run", "-a", "codex", "--no-sandbox", "--auto", "high",
          "--result-json", "-p", "test",
        ],
        fake.env
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      // Round al26: the file is the message verbatim (fs::write adds no
      // newline of its own), so the Plan's own trailing newline rides
      // through — the fake wrote it, the reader keeps it. Before, the
      // reader stripped one newline the message owned.
      expect(envelope.result).toBe("1. Inspect the tree.\n2. Plan the change.\n");
      expect(stderr).toContain("final message codex recorded itself");
    } finally {
      fake.cleanup();
    }
  });

  test("the codex event stream reaches the envelope through the sandbox too", async () => {
    const fake = createFakeBinaryEnv({
      codex: `${codexVersionPreamble}cat >/dev/null; printf '%s\\n' '${CODEX_EVENTS}'`,
      scode: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "codex", "--result-json", "-p", "test"],
        fake.env
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      expect(envelope.result).toBe("the reply");
      expect(envelope.codemux.session_id).toBe("0192b8d4-4d4f-7c4a-9d0e-6f5a4b3c2d1e");
    } finally {
      fake.cleanup();
    }
  });

  test("under --sandbox-trust untrusted a codex plan-only turn is an empty answer: no fallback file", async () => {
    // The round27 untrusted branch, end to end: the untrusted preset denies
    // harness state (where the fallback file now lives), so the launch
    // passes no --output-last-message file at all and the event stream is
    // the result's only source. A Plan-only turn -- the one case the file
    // existed for -- has no answer, so it follows the empty-answer contract
    // (src/result-empty.ts, docs/results-and-usage.md): result "" with
    // codemux.empty_answer and exit 1. The fake codex announces the flag on
    // stderr and exits 5 if it ever sees one, so the assertions prove it never did.
    const planOnlyEvents = [
      '{"type":"thread.started","thread_id":"0192b8d4-4d4f-7c4a-9d0e-6f5a4b3c2d1e"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"thinking"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"output_tokens":50}}',
    ].join("\n");
    const fake = createFakeBinaryEnv({
      codex:
        `${codexVersionPreamble}` +
        "while [ $# -gt 0 ]; do\n" +
        "  if [ \"$1\" = --output-last-message ]; then\n" +
        "    printf 'UNEXPECTED-FALLBACK-FLAG %s\\n' \"$2\" >&2; exit 5\n" +
        "  fi\n" +
        "  shift\n" +
        "done\n" +
        `cat >/dev/null; printf '%s\\n' '${planOnlyEvents}'`,
      scode: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
    });
    try {
      const { stdout, stderr, exitCode } = await runCli(
        ["run", "-a", "codex", "--sandbox-trust", "untrusted", "--result-json", "-p", "test"],
        fake.env
      );
      // Exit 1 is the envelope's own failure verdict; 5 would mean the
      // child saw the flag this branch must not pass.
      expect(exitCode).toBe(1);
      const envelope = JSON.parse(stdout);
      expect(envelope.result).toBe("");
      expect(envelope.codemux).toMatchObject({ empty_answer: true, finish: "empty-answer" });
      expect(stderr).toContain("ended without a final assistant message");
      expect(stderr).not.toContain("UNEXPECTED-FALLBACK-FLAG");
    } finally {
      fake.cleanup();
    }
  });

  test("without --result-json unverified codex text is retained but fails", async () => {
    const fake = createFakeBinaryEnv({
      codex: `${codexVersionPreamble}cat >/dev/null; printf 'the reply\\n'`,
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "codex", "--no-sandbox", "--auto", "high", "-p", "test"],
        fake.env
      );
      expect(exitCode).toBe(1);
      expect(stdout).toBe("the reply\n");
    } finally {
      fake.cleanup();
    }
  });

  test("a -m config alias reports the resolved model with model_alias beside it (design P5)", async () => {
    const fake = createFakeBinaryEnv({
      claude: `${claudeVersionPreamble}cat >/dev/null; printf '%s\\n' '${CLAUDE_ENVELOPE}'`,
    });
    const configDir = mkdtempSync(join(tmpdir(), "codemux-envelope-config-"));
    mkdirSync(join(configDir, "codemux"), { recursive: true });
    writeFileSync(
      join(configDir, "codemux", "config.yaml"),
      "models:\n  judge:\n    claude: claude-opus-5\n"
    );
    try {
      const { stdout, exitCode } = await runCli(
        [
          "run", "-a", "claude", "--no-sandbox", "--auto", "high",
          "--result-json", "-m", "judge", "-p", "test",
        ],
        { ...fake.env, XDG_CONFIG_HOME: configDir }
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      // `model` is the id the alias resolved to; `model_alias` is the
      // value as typed — the same pair the ledger line records.
      expect(envelope.codemux.model).toBe("claude-opus-5");
      expect(envelope.codemux.model_alias).toBe("judge");
      expect(envelope.codemux.served_model).toBe("claude-opus-5");
    } finally {
      fake.cleanup();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("zai --result-json reports the zai agent in the block", async () => {
    const fake = createFakeBinaryEnv({
      claude: `${claudeVersionPreamble}cat >/dev/null; printf '%s\\n' '{"type":"result","result":"OK","usage":{"input_tokens":5,"output_tokens":2},"modelUsage":{"glm-5.3":{}}}'`,
    });
    try {
      const { stdout, exitCode } = await runCli(
        [
          "run", "-a", "zai", "--no-sandbox", "--auto", "high",
          "--result-json", "-p", "test",
        ],
        { ...fake.env, ZAI_API_KEY: "test-key-123" }
      );
      expect(exitCode).toBe(0);
      const envelope = JSON.parse(stdout);
      expect(envelope.result).toBe("OK");
      expect(envelope.codemux.agent).toBe("zai");
      expect(envelope.codemux.model).toBe("glm-5.3");
    } finally {
      fake.cleanup();
    }
  });

});
