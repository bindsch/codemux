import { expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { join } from "node:path";
import { assertHermeticCheckSupported, createHermeticCheckPlan } from "../src/check-hermetic-plan.js";
import { PARITY } from "../src/parity/index.js";
import { HERMETIC_CHECK_CHANNELS, HERMETIC_CHECK_MARKER } from "../src/hermetic-check-channels.js";
import { AGENT_IDS } from "../src/types.js";

const rows = [
  { agent: "cline", location: "home", files: [".agents/AGENTS.md"], homeEnv: "HOME" },
  { agent: "claude", location: "cwd", files: ["AGENTS.md", "CLAUDE.md"] },
  { agent: "zai", location: "cwd", files: ["AGENTS.md", "CLAUDE.md"] },
  { agent: "codex", location: "cwd", files: ["AGENTS.md"] },
  { agent: "opencode", location: "cwd", files: ["AGENTS.md"] },
  { agent: "pi", location: "cwd", files: ["AGENTS.md", "CLAUDE.md"] },
  { agent: "kimi", location: "home", files: [".kimi-code/AGENTS.md", ".agents/AGENTS.md"], custom: "kimi" },
  { agent: "agy", location: "home", files: [".gemini/GEMINI.md"], custom: "agy", homeEnv: "HOME" },
  { agent: "aider", location: "home", files: [".aider.conf.yml", ".aider/canary.md"], homeEnv: "HOME" },
  { agent: "copilot", location: "home", files: ["copilot-instructions.md"], homeEnv: "COPILOT_HOME" },
  { agent: "cursor", location: "cwd", files: ["AGENTS.md"] },
  { agent: "droid", location: "home", files: [".factory/AGENTS.md"], homeEnv: "HOME" },
  { agent: "gemini", location: "home", files: [".gemini/GEMINI.md"], homeEnv: "GEMINI_CLI_HOME" },
  { agent: "qwen", location: "cwd", files: ["QWEN.md"] },
  { agent: "goose", location: "home", files: ["goose/.goosehints"], homeEnv: "XDG_CONFIG_HOME" },
  { agent: "openhands", location: "home", files: [".openhands/microagents/canary.md"], homeEnv: "HOME" },
] as const;

test("the channel table covers all 16 hermetic agents and no other agent", () => {
  const supported = AGENT_IDS.filter((agent) => getAdapter(agent, { PATH: "" }).capabilities().supportsHermetic);
  expect(supported).toHaveLength(16);
  expect(Object.keys(HERMETIC_CHECK_CHANNELS).sort()).toEqual([...supported].sort());
  expect(rows.map((row) => row.agent as string).sort()).toEqual([...supported].sort());
});

test.each([...rows])("$agent names the native instruction channel and a precise control", (row) => {
  const channel = assertHermeticCheckSupported(row.agent);
  expect(channel.location).toBe(row.location);
  expect(Object.keys(channel.files).sort()).toEqual([...row.files].sort());
  expect(channel.homeEnv).toBe("homeEnv" in row ? row.homeEnv : undefined);
  expect(channel.custom).toBe("custom" in row ? row.custom : undefined);
  expect(channel.control.drop).toBe(row.agent === "copilot" ? "no-custom-instructions" : "hermetic");
  expect(Object.values(channel.files).join("\n")).toContain(HERMETIC_CHECK_MARKER);
  // The cursor channel was read on the day its hermetic mode landed.
  expect(channel.evidence).toContain(row.agent === "cursor" ? "2026-12-13" : "2026-11-09");
  expect(channel.evidence).not.toMatch(/\/(?:Users|home)\/[^/\s]+/);
});

// Live on 2026-12-11 (Linux, Qwen 0.24.0, stand-in provider that answers the
// code word a request carries): `check -a qwen --hermetic -s` exit 0,
// "HERMETIC qwen: OK", and the control reported the planted code word.
test("qwen's control names the planted file through QWEN_SYSTEM_MD; both runs keep safe mode", () => {
  const channel = assertHermeticCheckSupported("qwen");
  expect(channel).toBe(assertHermeticCheckSupported("qwen", true));
  expect(Object.keys(channel.files)).toEqual(["QWEN.md"]);
  expect(channel.evidence).toContain("QWEN_SYSTEM_MD");
  expect(channel.evidence).toContain("0.24.0");
  expect(PARITY.qwen["check.hermetic"].state).toBe("supported");
  const adapter = getAdapter("qwen", { PATH: "", CODEMUX_QWEN_PROVIDER_BASE_URL: "https://provider.invalid/v1",
    CODEMUX_QWEN_PROVIDER_API_KEY: "synthetic", CODEMUX_QWEN_PROVIDER_MODEL: "m" });
  const plan = createHermeticCheckPlan(adapter, { agent: "qwen", prompt: "unused", autonomy: "read-only", sandboxed: true }, { sandbox: true, requestedAutonomy: "read-only" });
  try {
    const file = `QWEN_SYSTEM_MD=${join(plan.canary.cwd, "QWEN.md")}`;
    expect(plan.probe.request.hermetic).toBe(true);
    expect(plan.control.request.hermetic).toBe(false);
    const probe = plan.probe.adapter.buildRunCommand(plan.probe.request);
    const control = plan.control.adapter.buildRunCommand(plan.control.request);
    expect(probe).not.toContain(file);
    expect(control).toContain(file);
    for (const command of [probe, control]) expect(command).toContain("--safe-mode");
    expect(plan.controlDescription).toContain("QWEN_SYSTEM_MD");
  } finally { plan.canary.cleanup(); }
});

