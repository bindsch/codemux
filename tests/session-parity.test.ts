import { describe, expect, test } from "bun:test";
import {
  buildCopilotSessionCommand,
  copilotSessionAutonomyFlags,
  copilotSessionCapabilities,
  COPILOT_SESSION_FLOOR,
  COPILOT_SESSION_ID_PATTERN,
  parseCopilotSessionTurn,
} from "../src/session/copilot-session.js";
import {
  buildGooseSessionCommand,
  buildGooseSessionEnv,
  gooseSessionCapabilities,
  gooseSessionEffortEnv,
  gooseSessionMode,
  GOOSE_SESSION_FLOOR,
  GOOSE_SESSION_ID_PATTERN,
  parseGooseSessionTurn,
} from "../src/session/goose-session.js";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import { GooseAdapter } from "../src/adapters/goose.js";

const ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("copilot session wiring", () => {
  test("the floor and the minted id shape", () => {
    expect(COPILOT_SESSION_FLOOR).toBe("1.0.85");
    expect(COPILOT_SESSION_ID_PATTERN.test(ID)).toBe(true);
    expect(COPILOT_SESSION_ID_PATTERN.test("0cb916d")).toBe(false);
  });

  test("capabilities: live input, resume, deltas and the usage stream of the RPC session", () => {
    const caps = copilotSessionCapabilities();
    expect(caps.live_input).toBe(true);
    expect(caps.resume).toBe(true);
    expect(caps.deltas).toBe(true);
    expect(caps.usage_stream).toBe(true);
    expect(caps.permissions).toBe(true);
  });

  test("the session autonomy flags are the run adapter's mapping", () => {
    const adapter = new CopilotAdapter();
    for (const level of ["read-only", "low", "medium", "high"] as const) {
      expect(copilotSessionAutonomyFlags(level)).toEqual(adapter.mapAutonomy(level));
    }
  });

  test("first turn names the minted id; later turns resume it; hardening and json always ride", () => {
    expect(
      buildCopilotSessionCommand({
        autonomy: "read-only",
        sessionId: ID,
        firstTurn: true,
        prompt: "hello",
      })
    ).toEqual([
      "copilot",
      "--no-auto-update",
      "--no-bash-env",
      "--no-remote",
      "--no-remote-export",
      "--no-custom-instructions",
      "--no-experimental",
      "--disable-builtin-mcps",
      "--plan",
      "--session-id",
      ID,
      "--output-format",
      "json",
      "--silent",
    ]);
    expect(
      buildCopilotSessionCommand({
        autonomy: "high",
        model: "gpt-5.4",
        effort: "medium",
        sessionId: ID,
        firstTurn: false,
        prompt: "again",
      })
    ).toEqual([
      "copilot",
      "--no-auto-update",
      "--no-bash-env",
      "--no-remote",
      "--no-remote-export",
      "--no-custom-instructions",
      "--no-experimental",
      "--model",
      "gpt-5.4",
      "--allow-all",
      "--reasoning-effort",
      "medium",
      "--resume",
      ID,
      "--output-format",
      "json",
      "--silent",
    ]);
    expect(
      buildCopilotSessionCommand({
        autonomy: "low",
        sessionId: ID,
        firstTurn: false,
        prompt: "p",
        hermeticHome: "/private/home",
      }).slice(0, 3)
    ).toEqual(["env", "COPILOT_HOME=/private/home", "copilot"]);
  });

  test("the turn parse folds the wire and checks the session identity", () => {
    const wire = [
      JSON.stringify({ type: "assistant.message", data: { content: "answer" } }),
      JSON.stringify({ type: "result", sessionId: ID, exitCode: 0, usage: {} }),
    ].join("\n");
    expect(parseCopilotSessionTurn(wire, { knownSessionId: ID })).toEqual({
      answer: "answer",
      sessionId: ID,
      reportedExitCode: 0,
      errorText: null,
      wrongSession: false,
      noWire: false,
    });
    expect(parseCopilotSessionTurn(wire, { knownSessionId: "other" }).wrongSession).toBe(true);
    const noWire = parseCopilotSessionTurn("plain", { knownSessionId: ID });
    expect(noWire.noWire).toBe(true);
    expect(noWire.answer).toBeNull();
  });
});

describe("goose session wiring", () => {
  test("the floor and the goose-minted id shape", () => {
    expect(GOOSE_SESSION_FLOOR).toBe("1.50.1");
    expect(GOOSE_SESSION_ID_PATTERN.test("20250921_143022")).toBe(true);
    expect(GOOSE_SESSION_ID_PATTERN.test(ID)).toBe(false);
  });

  test("capabilities: live input, resume, and interrupt (live since 2026-12-09)", () => {
    const caps = gooseSessionCapabilities();
    expect(caps.live_input).toBe(true);
    expect(caps.resume).toBe(true);
    expect(caps.deltas).toBe(false);
    expect(caps.usage_stream).toBe(false);
    expect(caps.interrupt).toBe(true);
  });

  test("the session mode and effort env are the run adapter's mapping", () => {
    const adapter = new GooseAdapter();
    for (const level of ["read-only", "low", "medium", "high"] as const) {
      const runEnv = adapter.getRunEnv({ agent: "goose", prompt: "t", autonomy: level });
      expect(gooseSessionMode(level)).toBe(runEnv.GOOSE_MODE ?? "");
    }
    // The env spelling is pinned against the adapter's own getRunEnv: the
    // session env must be the run env for the same inputs (provider part
    // aside, which the caller threads in).
    const sessionEnv = buildGooseSessionEnv({
      autonomy: "medium",
      model: "m1",
      effort: "none",
      providerEnv: { OPENAI_API_KEY: "k" },
    });
    expect(sessionEnv).toEqual({
      GOOSE_MODE: "smart_approve",
      GOOSE_MODEL: "m1",
      GOOSE_THINKING_EFFORT: "off",
      OPENAI_API_KEY: "k",
    });
    expect(gooseSessionMode("read-only")).toBe("chat");
    expect(gooseSessionMode("high")).toBe("auto");
    expect(gooseSessionEffortEnv("none")).toBe("off");
    expect(gooseSessionEffortEnv("max")).toBe("max");
  });

  test("a fresh turn carries no session flags; a resume carries both flags", () => {
    expect(buildGooseSessionCommand({ prompt: "hello" })).toEqual([
      "goose",
      "run",
      "--output-format",
      "json",
      "-t",
      "hello",
    ]);
    expect(buildGooseSessionCommand({ prompt: "again", resumeSessionId: "20250921_143022" })).toEqual([
      "goose",
      "run",
      "--resume",
      "--session-id",
      "20250921_143022",
      "--output-format",
      "json",
      "-t",
      "again",
    ]);
    expect(
      buildGooseSessionCommand({ prompt: "p", hermeticEnvAssignments: ["XDG_CONFIG_HOME=/x"] })
    ).toEqual(["env", "XDG_CONFIG_HOME=/x", "goose", "run", "--output-format", "json", "-t", "p"]);
  });

  test("the turn parse folds the object, requires an id, and checks it on resume", () => {
    const object = JSON.stringify({
      session_id: "20250921_143022",
      content: "reply",
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const fresh = parseGooseSessionTurn(object, { knownSessionId: null });
    expect(fresh.noWire).toBe(false);
    expect(fresh.noSessionId).toBe(false);
    expect(fresh.sessionId).toBe("20250921_143022");
    expect(fresh.answer).toBe("reply");
    expect(fresh.usage.input_tokens).toBe(10);
    expect(parseGooseSessionTurn(object, { knownSessionId: "20250921_143022" }).wrongSession).toBe(false);
    expect(parseGooseSessionTurn(object, { knownSessionId: "19990101_000000" }).wrongSession).toBe(true);
    const noId = parseGooseSessionTurn(JSON.stringify({ content: "x" }), { knownSessionId: null });
    expect(noId.noSessionId).toBe(true);
    const noWire = parseGooseSessionTurn("nothing", { knownSessionId: null });
    expect(noWire.noWire).toBe(true);
    expect(noWire.usage.total_tokens).toBeNull();
  });
});
