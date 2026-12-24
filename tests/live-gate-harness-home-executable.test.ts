import { nativeLoginPaths } from "../src/native-login-paths.js";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { applyHarnessHomeSandboxBlocks, harnessHomeBlockedPaths } from "../src/launch/harness-home-sandbox.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { claudeLoginPaths } from "../src/claude-login.js";
import { strictLaunchFailureExitCode } from "../src/sandbox-command.js";
import { AGENT_IDS } from "../src/types.js";
import fixture from "./fixtures/live/live-gate-2.0.1-failures.json";

test("live K denial: reopen the executable inside the blocked store, never the store", () => {
  const operator = join(process.cwd(), "scratch/fix/operator");
  const binary = fixture.opencodeK.replace("env: ", "").replace(": Operation not permitted", "")
    .replace("<operator>", operator);
  const privateHome = join(process.cwd(), "scratch/fix/caller");
  const options: SandboxOptions = {};
  const blocks = harnessHomeBlockedPaths({ HOME: operator }, operator);
  applyHarnessHomeSandboxBlocks(options, privateHome, blocks);
  // The live command wraps the native binary in env to relocate HOME/XDG.
  const command = ["/usr/bin/env", `HOME=${privateHome}`, binary, "run"];
  // The grant is read-only (scode 0.6.7 or newer).
  const argv = buildScodeCommand(command, process.cwd(), "read-only", options, "scode", process.env, true);
  const values = (flag: string) => argv.flatMap((arg, i) => arg === flag ? [argv[i + 1]] : []);
  expect(values("--block")).toContain(join(operator, ".opencode"));
  expect(values("--allow")).toEqual([privateHome]);
  expect(values("--allow-ro")).toContain(binary);
  expect(values("--allow-ro")).not.toContain(join(operator, ".opencode/bin"));
  expect(() => buildScodeCommand(command, process.cwd(), "read-only", {
    ...options, callerBlockPaths: [join(operator, ".opencode")],
  }, "scode", process.env, true)).toThrow("--sandbox-block");
  // Session turns report this refusal as exit 64, like the strict-grant refusal.
  let refusal: unknown;
  try {
    buildScodeCommand(command, process.cwd(), "read-only", { ...options, callerBlockPaths: [join(operator, ".opencode")] }, "scode", process.env, true);
  } catch (error) {
    refusal = error;
  }
  expect(strictLaunchFailureExitCode(refusal)).toBe(64);
});

// Review 20: a scode without read-only grants (below 0.6.7) got the binary
// inside a blocked operator store as a writable grant, so a run could
// replace the harness the operator starts next outside the sandbox.
test.each([false, true])("a scode without read-only grants refuses an executable inside a blocked store (strict: %p)", (strict) => {
  const operator = join(process.cwd(), "scratch/fix/operator");
  const binary = join(operator, ".opencode/bin/opencode");
  const privateHome = join(process.cwd(), "scratch/fix/caller");
  const options: SandboxOptions = strict ? { strict: true } : {};
  applyHarnessHomeSandboxBlocks(options, privateHome, harnessHomeBlockedPaths({ HOME: operator }, operator));
  let refusal: unknown;
  try { buildScodeCommand(["/usr/bin/env", `HOME=${privateHome}`, binary, "run"], process.cwd(), "read-only", options); }
  catch (error) { refusal = error; }
  expect(String(refusal)).toContain("needs scode 0.6.7 or newer to grant it read-only");
  expect(String(refusal)).toContain(binary);
  expect(strictLaunchFailureExitCode(refusal)).toBe(64);
});

test.each([...AGENT_IDS])("%s harness-home grants only resolved command files under operator blocks", (agentId) => {
  const store = join(process.cwd(), "scratch/fix/operator", `.${agentId}`);
  const binary = join(store, "bin", agentId);
  const privateHome = join(process.cwd(), "scratch/fix/caller");
  const options: SandboxOptions = { agentId };
  applyHarnessHomeSandboxBlocks(options, privateHome, [store]);
  const argv = buildScodeCommand(["/usr/bin/env", `HOME=${privateHome}`, binary], undefined, "read-only", options, "scode", process.env, true, false, false, "darwin");
  expect(argv.slice(argv.indexOf("--allow"))).toEqual([
    "--allow", privateHome,
    "--allow-ro", binary, "--", "/usr/bin/env", `HOME=${privateHome}`, binary,
  ]);
  const outside = buildScodeCommand(["/usr/bin/synthetic"], undefined, "read-only", options);
  expect(outside.filter((arg) => arg === "--allow" || arg === "--allow-ro")).toHaveLength(1);
});

test("a Claude harness-home grants native lock paths only with the login-store opt-in", () => {
  const privateHome = join(process.cwd(), "scratch/fix/caller");
  const options: SandboxOptions = { agentId: "claude", loginStore: true };
  applyHarnessHomeSandboxBlocks(options, privateHome, [join(process.cwd(), "scratch/fix/operator/.claude")]);
  const argv = buildScodeCommand(["/usr/bin/synthetic"], undefined, "read-only", options);
  // On macOS the suite's HOME holds the keychain directory link (tests/setup.ts),
  // so the opt-in also grants it, as it does for an operator's real home.
  const nativePaths = process.platform === "darwin"
    ? [...nativeLoginPaths(process.env.HOME!).filter((path) => path.endsWith("/Library/Keychains")), ...claudeLoginPaths(process.env)] : [];
  const allows = argv.flatMap((arg, index) => arg === "--allow" ? [argv[index + 1]] : []);
  expect(allows).toEqual([privateHome, ...nativePaths]);
});

test("a failed canary session reports its own error and end events, not quota warnings", async () => {
  const { sessionFailureDetail } = await import("../src/hermetic-session-canary-driver.js");
  const detail = sessionFailureDetail({
    stderr: "Warning: quota gate: opencode: usage unreadable; proceeding\nreal stderr line\n",
    stdout: [
      JSON.stringify({ type: "turn_started", seq: 1 }),
      JSON.stringify({ type: "error", seq: 2, ts: "t", session_id: "s", raw: "x", message: "auth failed", code: "harness" }),
      JSON.stringify({ type: "session_ended", reason: "crash", exit_code: 1, harness_exit: { code: 1, signal: null } }),
      "not json",
    ].join("\n"),
    assistantText: "",
  });
  // An oversized event leaves a marker instead of vanishing.
  const { keepFailureEventForTest } = await import("../src/hermetic-session-canary-driver.js");
  const run = { failureEvents: undefined } as { failureEvents?: string[] };
  const envelope = (type: string, extra: object) => JSON.stringify({ seq: 7, ts: "t", session_id: "s", type, raw: null, ...extra });
  keepFailureEventForTest(run, envelope("error", { message: "x".repeat(70 * 1024) }));
  expect(run.failureEvents).toEqual(['{"type":"error","message":"(error event over 64 KiB omitted)"}']);
  // A nested "type":"error" inside another oversized event is not an event.
  keepFailureEventForTest(run, envelope("tool_call", { input: { type: "error" }, pad: "x".repeat(70 * 1024) }));
  expect(run.failureEvents).toHaveLength(1);
  // Events kept past the stdout cap win over the held stdout prefix.
  expect(sessionFailureDetail({ stderr: "", stdout: "", failureEvents: [JSON.stringify({ type: "session_ended", reason: "crash", exit_code: 1 })], assistantText: "" }))
    .toEqual(['session ended: {"reason":"crash","exit_code":1}']);
  expect(detail).toEqual([
    "real stderr line",
    'session error: {"type":"error","message":"auth failed","code":"harness"}',
    'session ended: {"reason":"crash","exit_code":1,"harness_exit":{"code":1,"signal":null}}',
  ]);
});

test("a failed canary session's failure detail carries a trimmed copy of the answer", async () => {
  const { sessionFailureDetail } = await import("../src/hermetic-session-canary-driver.js");
  const answer = ["I'll call the bash tool with `gate`.", "", `CODEMUX-MCP-RESULT-marker ${"x".repeat(260)}`].join("\n\n");
  const detail = sessionFailureDetail({ stderr: "", stdout: "", failureEvents: [], assistantText: answer });
  const answerLine = detail.find((line) => line.startsWith("assistant answer: "))!;
  // One line, whitespace collapsed, at most 200 characters of answer.
  expect(answerLine).not.toContain("\n");
  expect(answerLine.startsWith("assistant answer: I'll call the bash tool with `gate`. CODEMUX-MCP-RESULT-marker")).toBe(true);
  expect(answerLine.length).toBeLessThanOrEqual("assistant answer: ".length + 200 + 3);
  // An empty answer adds nothing.
  expect(sessionFailureDetail({ stderr: "", stdout: "", failureEvents: [], assistantText: "  \n " })).toEqual([]);
  // The answer is an eleventh line: it and the ten diagnostics all survive.
  const event = (index: number) => JSON.stringify({ type: "error", message: `e${index}` });
  const crowded = sessionFailureDetail({
    stderr: "one\ntwo\nthree\nfour\n\n", stdout: "", failureEvents: Array.from({ length: 6 }, (_, i) => event(i + 1)),
    assistantText: "the model's answer",
  });
  expect(crowded).toHaveLength(11);
  expect(crowded[9]).toStartWith("session");
  expect(crowded[crowded.length - 1]).toBe("assistant answer: the model's answer");
  // Model-chosen control characters never reach the terminal raw.
  const escaped = sessionFailureDetail({
    stderr: "", stdout: "", failureEvents: [], assistantText: "before\u001b]0;painted\u0007after",
  });
  expect(escaped).toEqual(["assistant answer: before\\x1b]0;painted\\x07after"]);
});

test("the OpenCode caller-home canary carries the authenticated model preference once", async () => {
  const { mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { seedHarnessHomeCanary } = await import("../src/hermetic-session-canary-home.js");
  const root = join(process.cwd(), "scratch", "fix", `model-seed-${process.pid}`);
  const authenticated = join(root, "auth"), home = join(root, "caller"), operatorHome = join(root, "operator");
  mkdirSync(join(authenticated, ".local", "state", "opencode"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(operatorHome, { recursive: true });
  const preference = JSON.stringify({ recent: [{ providerID: "zhipuai-coding-plan", modelID: "glm-5.3" }] });
  writeFileSync(join(authenticated, ".local", "state", "opencode", "model.json"), preference, { mode: 0o600 });
  const plant = { home, operatorHome, env: {} } as unknown as Parameters<typeof seedHarnessHomeCanary>[1];
  try {
    seedHarnessHomeCanary("opencode", plant, authenticated);
    // A second seed must not overwrite the caller's copy, even when the
    // authenticated preference changed in between.
    writeFileSync(join(authenticated, ".local", "state", "opencode", "model.json"), "{\"changed\":true}", { mode: 0o600 });
    seedHarnessHomeCanary("opencode", plant, authenticated);
    expect(readFileSync(join(home, ".local", "state", "opencode", "model.json"), "utf8")).toBe(preference);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
