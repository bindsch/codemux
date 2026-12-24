/** Review round 8. A Qwen deny session carries no MCP server, a
 * caller-owned home under deny has its tool commands turned off, and
 * --final removes a strict Qwen session's home (the Kimi strict session
 * home is the session's private home and goes the same way). Fixtures
 * and scenario fakes only: no harness and no model is started. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GooseAdapter } from "../src/adapters/goose.js";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { writeQwenRunSettings } from "../src/qwen-effort.js";
import { openQwenSessionStrictHome, qwenSessionStrictHomePath, removeQwenSessionStrictHome } from "../src/qwen-strict-home.js";
import { QWEN_DENY_MCP_SERVER_PREFIX, qwenNoMcpServersArgs } from "../src/qwen-tools.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import { buildPiSessionCommand } from "../src/session/pi-session.js";
import { QWEN_DRIVER_PROFILE } from "../src/session/qwen-driver.js";
import { buildQwenSessionCommand } from "../src/session/qwen-session.js";
import { prepareCallerTurnContext } from "../src/session/turn-driver-caller-context.js";
import type { RunRequest } from "../src/types.js";
import { hermeticFixture } from "./helpers/session-cli-hermetic.js";
import { stateRoot, turnLaunchFixture } from "./helpers/session-turn-launch.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/qwen-deny-final-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
const base = { sessionId: ID, firstTurn: true, autonomy: "high" as const };
const flagValue = (argv: string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
};

test("qwen deny: no --mcp-config, and one allowed server name that no server has", () => {
  const playwright = { playwrightMcp: true, playwrightMcpPath: "/bin/sh" };
  const plain = buildQwenSessionCommand({ ...base, ...playwright });
  expect(plain).toContain("--mcp-config");
  expect(plain).not.toContain("--allowed-mcp-server-names");
  for (const firstTurn of [true, false]) {
    for (const callerOwnedHome of [false, true]) {
      const deny = buildQwenSessionCommand({ ...base, firstTurn, callerOwnedHome, ...playwright, denyPolicy: true });
      expect(deny).not.toContain("--mcp-config");
      expect(deny).toContain("--exclude-tools");
      const allowed = flagValue(deny, "--allowed-mcp-server-names")!;
      expect(allowed).toMatch(new RegExp(`^${QWEN_DENY_MCP_SERVER_PREFIX}[0-9a-f-]{36}$`));
      // The value after the name is the next flag: the list holds one name.
      expect(deny[deny.indexOf(allowed) + 1]).toStartWith("--");
      // Qwen matches names with * and ? wildcards; the name holds neither.
      expect(allowed).not.toMatch(/[*?]/);
    }
  }
  // The name is random on every turn, so a project file cannot name a server after it.
  const names = new Set([1, 2, 3].map(() => flagValue(buildQwenSessionCommand({ ...base, denyPolicy: true }), "--allowed-mcp-server-names")));
  expect(names.size).toBe(3);
  expect(() => qwenNoMcpServersArgs("*")).toThrow("random server name");
});

test("qwen deny through the driver profile: the Playwright request adds no server", () => {
  const input = { text: "p", sessionId: ID, firstTurn: true, hermeticHome: null, autonomy: "high" as const,
    playwrightMcp: true, qwenPlaywrightPath: "/bin/sh" };
  const deny = QWEN_DRIVER_PROFILE.buildTurnCommand({ ...input, denyPolicy: true });
  expect(deny).not.toContain("--mcp-config");
  expect(deny).toContain("--allowed-mcp-server-names");
  expect(QWEN_DRIVER_PROFILE.buildTurnCommand(input)).toContain("--mcp-config");
  // --tools none alone is a tool selection, not the deny policy: its MCP request stands.
  expect(QWEN_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "none" })).not.toContain("--allowed-mcp-server-names");
});

test("qwen deny with a caller-owned home: the system settings turn the tool commands off", () => {
  const brand = join(root, "brand", ".qwen");
  mkdirSync(brand, { recursive: true });
  const written = writeQwenRunSettings(brand, { denyToolCommands: true });
  expect(JSON.parse(readFileSync(written.path, "utf8"))).toEqual({
    model: {}, tools: { discoveryCommand: "", callCommand: "" }, mcp: { serverCommand: "" },
  });
  written.finalize();
  const effort = writeQwenRunSettings(brand, { effort: "low" });
  expect(JSON.parse(readFileSync(effort.path, "utf8"))).toEqual({ model: { reasoningEffort: "low" } });
  effort.finalize();

  const operator = join(root, "operator");
  const work = join(root, "work");
  for (const dir of [operator, work]) mkdirSync(dir, { recursive: true });
  const home = openCallerHarnessHome({ agent: "qwen", dir: join(root, "caller"), cwd: work, sourceHome: operator,
    sourceEnv: {}, blockedPaths: [], apiKeyAuth: true, providerOverride: true });
  const adapter = new QwenAdapter(() => "/opt/bin/qwen", { HOME: operator, PATH: "/usr/bin:/bin" });
  const request: RunRequest = { agent: "qwen", prompt: "p", autonomy: "high", sandboxed: true, cwd: work };
  const input = { agent: "qwen" as const, adapter, request, home, override: null, model: undefined };
  expect(prepareCallerTurnContext(input).qwenEffortSettings).toBeUndefined();
  const context = prepareCallerTurnContext({ ...input, denyPolicy: true });
  const path = context.qwenEffortSettings!.path;
  expect(path.startsWith(`${home.dir}/`)).toBe(true);
  expect(JSON.parse(readFileSync(path, "utf8")).tools).toEqual({ discoveryCommand: "", callCommand: "" });
  expect(JSON.parse(readFileSync(path, "utf8")).mcp).toEqual({ serverCommand: "" });
  context.qwenEffortSettings!.finalize();
  // A preview names a path and writes nothing.
  const preview = prepareCallerTurnContext({ ...input, denyPolicy: true, printOnly: true });
  expect(existsSync(preview.qwenEffortSettings!.path)).toBe(false);
});

test("goose and pi deny cover MCP and extension tools by their own carrier", () => {
  // Goose: chat mode runs no tool at all, with the Playwright request too.
  const goose = new GooseAdapter({ HOME: "/nonexistent", PATH: "" });
  const request: RunRequest = { agent: "goose", prompt: "p", autonomy: "high", sandboxed: true, enablePlaywrightMcp: true };
  expect(goose.getRunEnv(request, { gooseChatOnly: true }).GOOSE_MODE).toBe("chat");
  // Pi: the deny extension rides beside the Playwright extension; its
  // tool_call handler runs before every tool, extension tools included.
  const argv = buildPiSessionCommand({ sessionId: ID, autonomy: "high", hermetic: false,
    denyExtensionPath: "/state/.codemux/codemux-deny.js", mcpExtensionPath: "/state/.codemux/playwright.mjs" });
  expect(argv).toContain("/state/.codemux/codemux-deny.js");
  expect(argv).toContain("/state/.codemux/playwright.mjs");
});

test("removing a strict session home: gone, idempotent, and refused through a planted link", () => {
  const brand = join(root, "remove", ".qwen");
  mkdirSync(brand, { recursive: true });
  // Nothing was ever created: nothing to remove.
  expect(removeQwenSessionStrictHome(brand, ID)).toBe(true);
  const { home } = openQwenSessionStrictHome(brand, ID, true);
  expect(home).toBe(qwenSessionStrictHomePath(brand, ID));
  mkdirSync(join(home, "projects"));
  writeFileSync(join(home, "projects", "transcript.jsonl"), "{}\n");
  expect(removeQwenSessionStrictHome(brand, ID)).toBe(true);
  expect(existsSync(home)).toBe(false);
  expect(removeQwenSessionStrictHome(brand, ID)).toBe(true);
  expect(() => removeQwenSessionStrictHome(brand, "../x")).toThrow("session id");
  // A sessions directory swapped for a link must not aim the removal elsewhere.
  const outside = join(root, "outside");
  mkdirSync(join(outside, ID), { recursive: true });
  writeFileSync(join(outside, ID, "keep"), "keep");
  rmSync(dirname(home), { recursive: true });
  symlinkSync(outside, dirname(home));
  expect(() => removeQwenSessionStrictHome(brand, ID)).toThrow("not a directory this user owns");
  expect(readFileSync(join(outside, ID, "keep"), "utf8")).toBe("keep");
});

test("qwen: --final removes the strict session home", async () => {
  {
    const s = turnLaunchFixture("qwen");
    try {
      const first = await s.run(["--hermetic", "--sandbox-strict", "--permission-policy", "deny"]);
      expect(first.exitCode, first.stderr).toBe(0);
      const id = first.events.find((event) => event.type === "session_started")!.session_id as string;
      const home = qwenSessionStrictHomePath(stateRoot(s.home, "qwen"), id);
      expect(existsSync(home)).toBe(true);
      // Without --final the home stays for the resume.
      const resumed = await s.run(["--hermetic", "--sandbox-strict", "--resume", id]);
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      expect(existsSync(home)).toBe(true);
      const final = await s.run(["--hermetic", "--sandbox-strict", "--resume", id, "--final"]);
      expect(final.exitCode, final.stderr).toBe(0);
      expect(existsSync(home)).toBe(false);
      expect(final.events.at(-1)!.resumable).toBe(false);
    } finally { s.cleanup(); }
  }
}, 60_000);

test("kimi: --final removes the strict session home, which is the session's private home", async () => {
  const s = hermeticFixture("kimi");
  try {
    const first = await s.run(["--hermetic", "--sandbox-strict"]);
    expect(first.exitCode, first.stderr).toBe(0);
    const started = first.events.find((event) => event.type === "session_started")!;
    const home = started.private_home as string;
    expect(existsSync(home)).toBe(true);
    const final = await s.run(["--hermetic", "--sandbox-strict", "--resume", started.session_id as string, "--final"]);
    expect(final.exitCode, final.stderr).toBe(0);
    expect(existsSync(home)).toBe(false);
  } finally { s.cleanup(); }
}, 60_000);
