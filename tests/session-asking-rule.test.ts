// The asking rule of a session at --auto low (src/session/asking-rule.ts,
// docs/session-protocol.md): the caller is asked before every tool call
// that writes, executes or reaches the network, and a read inside the
// working directory is not asked. One row per harness with a permission
// channel, checked against what carries the rule there: the launch
// command, the settings file, the extension, or the driver's own answer.
// Live sessions per harness: scratch/parity/review26/perm2/evidence.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enforceKimiSessionAskRules, KIMI_ASK_RULE_REASON, parseKimiConfig } from "../src/kimi-hermetic.js";
import { PARITY } from "../src/parity/index.js";
import { acpReadInside, ASKING_AGENTS, ASKING_RULE, ASKING_RULE_EXCEPTIONS, insideWorkingDirectory, KIMI_ASK_TOOLS, openCodeAskPermission, type AskingAgent } from "../src/session/asking-rule.js";
import { sessionCapabilities } from "../src/session/capabilities.js";
import { claudeSessionAutonomyFlags } from "../src/session/claude-session/builders.js";
import { buildClineSessionCommand } from "../src/session/cline-session.js";
import { codexSessionPolicy } from "../src/session/codex-protocol-builders.js";
import { copilotSessionAutonomyFlags } from "../src/session/copilot-session.js";
import { parseAiderPrompt } from "../src/session/aider-ask.js";
import { DROID_ASK_AUTONOMY, droidAskPlan, droidOpenRequest } from "../src/session/droid-ask.js";
import { buildDroidSessionCommand } from "../src/session/droid-session.js";
import { geminiSessionAutonomyFlags } from "../src/session/gemini-session.js";
import { GOOSE_ACP } from "../src/session/goose-acp.js";
import { openCodeAcpPlan } from "../src/session/opencode-ask-driver.js";
import { OPENHANDS_ACP } from "../src/session/openhands-acp.js";
import { PI_UNASKED_TOOLS, piAskExtension } from "../src/session/pi-ask.js";
import { qwenSessionAutonomyFlags } from "../src/session/qwen-session.js";
import { AGENT_IDS } from "../src/adapters/index.js";

// A real directory: the containment check resolves the working directory.
const CWD = realpathSync(mkdtempSync(join(tmpdir(), "codemux-asking-rule-")));
writeFileSync(join(CWD, "README.md"), "probe\n");
afterAll(() => rmSync(CWD, { recursive: true, force: true }));
type Kind = "write" | "execute" | "network" | "read";
/** Whether the caller is asked about one call of each kind; null where the harness itself decides under the pinned setting. */
type Verdicts = Record<Kind, boolean | null>;
const BY_SETTING: Verdicts = { write: null, execute: null, network: null, read: null };

const request = (toolCall: Record<string, unknown>) => ({ id: 1, raw: "{}", toolCall, options: [] }) as never;
const gooseCall = (toolName: string, extensionName: string, rawInput: Record<string, unknown>) => {
  const call = { toolCallId: "c1", kind: "other", rawInput };
  return GOOSE_ACP.unasked!(request(call), [{ id: "c1", name: toolName, input: rawInput, update: { _meta: { goose: { toolCall: { toolName, extensionName } } } } }], CWD);
};
const openhandsCalls = (...calls: { kind: string; input: Record<string, unknown> }[]) =>
  OPENHANDS_ACP.unasked!(request({ toolCallId: "confirmation-x", kind: "other", title: "Confirm Agent Actions" }),
    calls.map((call, index) => ({ id: `c${index}`, name: "tool", input: call.input, update: { kind: call.kind } })), CWD);

/** Loads pi's ask extension and reports whether one tool call opens the dialog. */
async function piAsks(tool: string): Promise<boolean> {
  let handler: (event: unknown, ctx: unknown) => Promise<unknown> = async () => undefined;
  const factory = new Function(`${piAskExtension().replace("export default function", "return function")}`)() as (pi: unknown) => void;
  factory({ registerCommand: () => {}, on: (_event: string, fn: typeof handler) => { handler = fn; } });
  let asked = false;
  await handler({ toolName: tool, input: {} }, { ui: { confirm: async () => { asked = true; return true; } } });
  return asked;
}

const CHECKS: Record<AskingAgent, () => Verdicts | Promise<Verdicts>> = {
  // Manual mode with the stdio prompt tool and no allow rule: every call Claude Code would prompt for goes to the caller.
  claude: () => {
    const flags = claudeSessionAutonomyFlags("low", CWD);
    expect(flags).toEqual(["--permission-mode", "manual"]);
    return BY_SETTING;
  },
  zai: () => { expect(claudeSessionAutonomyFlags("low", CWD)).not.toContain("--allowedTools"); return BY_SETTING; },
  codex: () => {
    expect(codexSessionPolicy("low", true, CWD)).toEqual({ sandbox: "read-only", approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } });
    return BY_SETTING;
  },
  gemini: () => { expect(geminiSessionAutonomyFlags("low")).toEqual(["--approval-mode", "default"]); return BY_SETTING; },
  qwen: () => { expect(qwenSessionAutonomyFlags("low")).toEqual(["--approval-mode", "default"]); return BY_SETTING; },
  copilot: () => { expect(copilotSessionAutonomyFlags("low")).toEqual(["--allow-tool", "read"]); return BY_SETTING; },
  cline: () => {
    const argv = buildClineSessionCommand({ autonomy: "low" });
    expect(argv.slice(argv.indexOf("--auto-approve"), argv.indexOf("--auto-approve") + 2)).toEqual(["--auto-approve", "false"]);
    // Cline asks about every call; the driver answers these itself.
    const unasked = (toolCall: Record<string, unknown>) => acpReadInside(toolCall, CWD);
    expect(unasked({ kind: "read", rawInput: { files: [{ path: `${CWD}/a.txt` }, { path: `${CWD}/../outside.txt` }] } })).toBe(false);
    expect(unasked({ kind: "read", rawInput: {} })).toBe(false);
    // Review a35: a search that names no recognized path asks, like a read; one that names a path inside does not.
    expect(unasked({ kind: "search", rawInput: { queries: ["x"] } })).toBe(false);
    expect(unasked({ kind: "search", rawInput: { SearchPath: "/synthetic/elsewhere", Query: "x" } })).toBe(false);
    expect(unasked({ kind: "search", rawInput: { path: CWD, queries: ["x"] } })).toBe(true);
    expect(unasked({ kind: "search", rawInput: { path: "/synthetic/elsewhere", queries: ["x"] } })).toBe(false);
    return {
      write: !unasked({ kind: "edit", rawInput: { path: `${CWD}/a.txt`, new_text: "x" } }),
      execute: !unasked({ kind: "execute", rawInput: { commands: ["ls"] } }),
      network: !unasked({ kind: "fetch", rawInput: { requests: [{ url: "https://example.invalid" }] } }),
      read: !unasked({ kind: "read", rawInput: { files: [{ path: `${CWD}/README.md` }] } }),
    };
  },
  pi: async () => {
    expect([...PI_UNASKED_TOOLS]).toEqual(["read", "grep", "find", "ls"]);
    for (const tool of ["edit", "powershell", "some_extension_tool"]) expect(await piAsks(tool), tool).toBe(true);
    for (const tool of ["grep", "find", "ls"]) expect(await piAsks(tool), tool).toBe(false);
    return { write: await piAsks("write"), execute: await piAsks("bash"), network: await piAsks("browser_navigate"), read: await piAsks("read") };
  },
  kimi: () => {
    const home = mkdtempSync(join(tmpdir(), "codemux-ask-rule-"));
    try {
      const brand = join(home, ".kimi-code");
      mkdirSync(brand, { mode: 0o700 });
      writeFileSync(join(brand, "config.toml"), 'default_model = "m"\n[permission]\nrules = [{ decision = "deny", pattern = "Agent" }]\n', { mode: 0o600 });
      enforceKimiSessionAskRules(brand, KIMI_ASK_TOOLS);
      enforceKimiSessionAskRules(brand, KIMI_ASK_TOOLS);
      const rules = (): { decision: string; pattern: string; reason?: string }[] =>
        ((parseKimiConfig(readFileSync(join(brand, "config.toml"), "utf8")).permission as { rules?: never[] } | undefined)?.rules ?? []);
      const asked = (tool: string) => rules().some((rule) => rule.decision === "ask" && rule.pattern === tool && rule.reason === KIMI_ASK_RULE_REASON);
      expect(rules().length).toBe(1 + KIMI_ASK_TOOLS.length);
      const verdicts = { write: asked("Write") && asked("Edit"), execute: asked("Bash"), network: asked("WebSearch") && asked("FetchURL"), read: asked("Read") || asked("Grep") || asked("Glob") };
      // A turn that does not ask removes codemux's rules and keeps the consumer's.
      enforceKimiSessionAskRules(brand, []);
      expect(rules()).toEqual([{ decision: "deny", pattern: "Agent" }]);
      expect(parseKimiConfig(readFileSync(join(brand, "config.toml"), "utf8")).default_model).toBe("m");
      return verdicts;
    } finally { rmSync(home, { recursive: true, force: true }); }
  },
  opencode: () => {
    const plain = openCodeAcpPlan(["opencode", "--pure", "run", "--format", "json"], {})!;
    expect(plain.argv).toEqual(["env", `OPENCODE_PERMISSION=${JSON.stringify(openCodeAskPermission(false))}`, "opencode", "--pure", "acp"]);
    const home = openCodeAcpPlan(["env", "XDG_DATA_HOME=/synthetic/data", 'OPENCODE_CONFIG_CONTENT={"mcp":{"playwright":{}}}', "opencode", "--pure", "run", "--format", "json"], {})!;
    expect(home.argv.slice(0, 3)).toEqual(["env", "XDG_DATA_HOME=/synthetic/data", 'OPENCODE_CONFIG_CONTENT={"mcp":{"playwright":{}}}']);
    expect(home.argv.slice(3)).toEqual([`OPENCODE_PERMISSION=${JSON.stringify(openCodeAskPermission(true))}`, "opencode", "--pure", "acp"]);
    expect(openCodeAskPermission(true)["playwright_*"]).toBe("ask");
    const rules = openCodeAskPermission(false) as Record<string, string | undefined>;
    return { write: rules["edit"] === "ask", execute: rules["bash"] === "ask", network: rules["webfetch"] === "ask" && rules["websearch"] === "ask",
      read: ["read", "glob", "grep", "list", "*"].some((key) => rules[key] !== undefined) };
  },
  aider: () => {
    const ask = (question: string, subject: string) => parseAiderPrompt(`${question} (Y)es/(N)o [Yes]: `, [subject], true);
    const kind = (question: string, subject: string) => (ask(question, subject) as { kind: string }).kind;
    expect(kind("Allow edits to file that has not been added to the chat?", "a.txt")).toBe("write");
    // A question outside aider's own list is not answered at all.
    expect(ask("Delete everything?", "x")).toEqual({ kind: "unknown", question: "Delete everything?" });
    const read = ask("Add file to the chat?", "README.md") as { kind: string; input: { path: string } };
    return { write: kind("Create new file?", "alpha.txt") === "write", execute: kind("Run shell command?", "ls") === "execute", network: kind("Add URL to the chat?", "https://example.invalid") === "network",
      // A read is a question too; the driver answers it itself when the path is inside the working directory.
      read: !(read.kind === "read" && insideWorkingDirectory(read.input.path, CWD)) };
  },
  droid: () => {
    // The session opens at Droid's level `off`, whatever --auto the command still carries for the flag check.
    const plan = droidAskPlan(buildDroidSessionCommand({ autonomy: "low" }))!;
    expect(JSON.parse(droidOpenRequest(plan, CWD).line).params).toMatchObject({ interactionMode: "auto", autonomyLevel: "off" });
    expect(DROID_ASK_AUTONOMY).toBe("off");
    return BY_SETTING;
  },
  goose: () => {
    expect(gooseCall("tree", "developer", { path: "/synthetic/elsewhere" })).toBe(false);
    expect(gooseCall("tree", "other-extension", { path: CWD })).toBe(false);
    expect(gooseCall("tree", "developer", {})).toBe(false); // review a35: no path asks
    return { write: !gooseCall("write", "developer", { path: `${CWD}/a.txt`, content: "x" }), execute: !gooseCall("shell", "developer", { command: "cat README.md" }),
      network: !gooseCall("fetch", "computercontroller", { url: "https://example.invalid" }), read: !gooseCall("tree", "developer", { path: CWD }) };
  },
  openhands: () => {
    const view = { kind: "read", input: { command: "view", path: `${CWD}/README.md` } };
    expect(openhandsCalls()).toBe(false);
    expect(openhandsCalls({ kind: "read", input: { command: "view", path: "/synthetic/elsewhere/x" } })).toBe(false);
    expect(openhandsCalls(view, { kind: "think", input: {} })).toBe(true);
    // One request covers every pending action: a read beside a write asks.
    expect(openhandsCalls(view, { kind: "edit", input: { command: "create", path: `${CWD}/a.txt` } })).toBe(false);
    return { write: !openhandsCalls({ kind: "edit", input: { command: "create", path: `${CWD}/a.txt` } }), execute: !openhandsCalls({ kind: "execute", input: { command: "ls" } }),
      network: !openhandsCalls({ kind: "fetch", input: { url: "https://example.invalid" } }) && !openhandsCalls({ kind: "other", input: {} }), read: !openhandsCalls(view) };
  },
};

describe("the asking rule at --auto low", () => {
  test("the table has one row for every harness with a permission channel", () => {
    expect([...ASKING_AGENTS].sort() as string[]).toEqual(AGENT_IDS.filter((agent) => sessionCapabilities(agent).permissions).sort());
    expect(Object.keys(ASKING_RULE).sort()).toEqual([...ASKING_AGENTS].sort());
    expect(Object.keys(CHECKS).sort()).toEqual([...ASKING_AGENTS].sort());
  });

  for (const agent of ASKING_AGENTS) {
    test(`${agent}: a write, an execution and a network call ask; a read inside the working directory does not`, async () => {
      const verdicts = await CHECKS[agent]();
      const row = ASKING_RULE[agent];
      // Where codemux carries the rule, every kind has a verdict of codemux's own code.
      if (row.carrier !== "setting" || agent === "kimi" || agent === "opencode") expect(verdicts).toEqual({ write: true, execute: true, network: true, read: false });
      else expect(verdicts).toEqual(BY_SETTING);
    });
  }

  test("the harnesses that do not follow the rule in every session are the gaps of the parity cell", () => {
    const gaps = AGENT_IDS.filter((agent) => PARITY[agent]["session.permission-channel.same-asking-rule"].state !== "supported");
    expect(gaps.sort() as string[]).toEqual(Object.keys(ASKING_RULE_EXCEPTIONS).sort());
  });

  test("a path is inside the working directory only when it resolves below it", () => {
    expect(insideWorkingDirectory("README.md", CWD)).toBe(true);
    expect(insideWorkingDirectory(`${CWD}/src/a.ts`, CWD)).toBe(true);
    expect(insideWorkingDirectory("../x", CWD)).toBe(false);
    expect(insideWorkingDirectory("/etc/passwd", CWD)).toBe(false);
    for (const value of [undefined, 7, "", "a\0b"]) expect(insideWorkingDirectory(value, CWD)).toBe(false);
  });
});
