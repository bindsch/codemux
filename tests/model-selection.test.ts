// Which model a launch gets when `-m` is absent, and what stderr says.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig } from "../src/config.js";
import { deprecationText } from "../src/deprecations.js";
import { announceLaunch, modelSuffix, selectModel, type ModelRequest } from "../src/model-selection.js";
import type { CodemuxConfig } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "codemux-select-")));
  mkdirSync(join(cwd, ".git"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const HOME = { HOME: "/nonexistent-home", PATH: "/usr/bin" };
const claude = (environment: Record<string, string> = {}) => new ClaudeAdapter({ ...HOME, ...environment });
const select = (request: Partial<ModelRequest> = {}) => selectModel({
  adapter: claude(), config: getDefaultConfig(), option: undefined, selectable: true, cwd,
  passthroughEnv: [], ignoreProject: false, ...request,
});
const withUser = (hold: string): CodemuxConfig => ({ ...getDefaultConfig(), defaults: { claude: { hold } } });
const project = (text: string): void => writeFileSync(join(cwd, ".codemux.yaml"), text);

describe("precedence", () => {
  test("-m, then project, then user, then shipped", () => {
    expect(select().description).toBe("model: claude-opus-5-6, codemux default");
    const config = withUser("claude-user");
    expect(select({ config }).description).toBe("model: claude-user, user default in config.yaml");
    project("defaults: { claude: claude-project }\n");
    expect(select({ config }).description).toBe("model: claude-project, project default in .codemux.yaml");
    expect(select({ config, option: "claude-typed" })).toMatchObject({
      model: "claude-typed", alias: undefined, description: "model: claude-typed, -m",
    });
  });

  test("a project file without an entry for the harness leaves the user's default", () => {
    project("defaults: { codex: gpt-6-luna }\n");
    expect(select({ config: withUser("claude-user") }).model).toBe("claude-user");
  });

  test("a hermetic launch does not read the project file, not even an invalid one", () => {
    project("quota: false\n");
    expect(select({ ignoreProject: true }).model).toBe("claude-opus-5-6");
    expect(() => select()).toThrow("may set only 'defaults'");
  });

  test("a typed -m does not read the project file", () => {
    project("quota: false\n");
    expect(select({ option: "opus" })).toMatchObject({ model: "opus", alias: "opus" });
  });

  test("a configured name resolves through the aliases, as -m does", () => {
    const config = withUser("mine");
    config.models.mine = { claude: "claude-opus-5-5" };
    // model_alias is the typed -m value, so a default reports only its model.
    expect(select({ config })).toMatchObject({ model: "claude-opus-5-5", alias: undefined });
    expect(select({ config, option: "mine" })).toMatchObject({ model: "claude-opus-5-5", alias: "mine" });
  });

  test("an empty -m is refused, not read as absent", () => {
    expect(() => select({ option: "" })).toThrow(UsageRefusalError);
  });

  test("a missing --cwd is refused as before", () => {
    expect(() => select({ cwd: join(cwd, "missing") })).toThrow(UsageRefusalError);
  });
});

describe("launches without a codemux model", () => {
  test("-m harness-default passes no model, also over a user default", () => {
    expect(select({ option: "harness-default", config: withUser("claude-user") })).toEqual({
      model: undefined, alias: undefined, description: "model: harness default, -m harness-default", note: null,
    });
    expect(select({ config: withUser("harness-default") }).model).toBeUndefined();
  });

  test("a mode that takes no model gets none", () => {
    expect(select({ selectable: false })).toEqual({ model: undefined, alias: undefined, description: null, note: null });
  });

  test("a harness without a shipped default says which key to set", () => {
    const selection = select({ adapter: getAdapter("opencode") });
    expect(selection.model).toBeUndefined();
    expect(selection.note).toContain("defaults.opencode");
  });

  test("a Codex experiment still needs a typed -m", () => {
    expect(select({ requireOption: true }).model).toBeUndefined();
  });
});

describe("other endpoints", () => {
  const override = { CODEMUX_CLAUDE_PROVIDER_BASE_URL: "https://p.example", CODEMUX_CLAUDE_PROVIDER_API_KEY: "k" };

  test("an override that names its model decides it", () => {
    const adapter = claude({ ...override, CODEMUX_CLAUDE_PROVIDER_MODEL: "vendor-model" });
    expect(select({ adapter, config: withUser("claude-user") })).toMatchObject({
      model: undefined, description: "model: vendor-model, provider override",
    });
  });

  test("an override's model also applies with -m harness-default, as the documentation says", () => {
    const adapter = claude({ ...override, CODEMUX_CLAUDE_PROVIDER_MODEL: "vendor-model" });
    expect(select({ adapter, option: "harness-default" }).description).toBe("model: vendor-model, provider override");
  });

  test("an override without a model gets no default, and the adapter still refuses it", () => {
    const adapter = claude(override);
    const { model } = select({ adapter, config: withUser("claude-user") });
    expect(model).toBeUndefined();
    expect(() => adapter.validateRunRequest({ agent: "claude", prompt: "x", model, sandboxed: true }))
      .toThrow("needs a model for the provider override");
  });

  test("ANTHROPIC_BASE_URL withholds the shipped default and keeps a configured one", () => {
    const adapter = claude({ ANTHROPIC_BASE_URL: "https://gateway.example" });
    const selection = select({ adapter, passthroughEnv: ["ANTHROPIC_BASE_URL"] });
    expect(selection).toMatchObject({ model: undefined, description: "model: harness default, because of ANTHROPIC_BASE_URL" });
    expect(selection.note).toContain("defaults.claude");
    expect(select({ adapter, passthroughEnv: ["ANTHROPIC_BASE_URL"], config: withUser("gateway-model") }).model).toBe("gateway-model");
  });
});

describe("a resumed session", () => {
  test("keeps its recorded model over every default", () => {
    project("defaults: { claude: claude-project }\n");
    expect(select({ recorded: "claude-old", config: withUser("claude-user") })).toEqual({
      model: "claude-old", alias: undefined, description: "model: claude-old, resumed session", note: null,
    });
  });

  test("recorded without a model gets none", () => {
    expect(select({ recorded: null })).toMatchObject({
      model: undefined, description: "model: harness default, resumed session",
    });
  });
});

describe("the launch lines", () => {
  const lines = (run: () => void): string[] => {
    const seen: string[] = [];
    const error = spyOn(console, "error").mockImplementation((...values: unknown[]) => { seen.push(values.join(" ")); });
    try { run(); } finally { error.mockRestore(); }
    return seen;
  };

  test("name the model and its source", () => {
    expect(lines(() => announceLaunch("Running with", "claude", select(), true)))
      .toEqual(["Running with claude (model: claude-opus-5-6, codemux default) (sandboxed)..."]);
    expect(modelSuffix(select({ selectable: false }))).toBe("");
  });

  test("a deprecated harness prints one warning with the replacement", () => {
    const selection = select({ adapter: getAdapter("gemini"), option: "gemini-pro" });
    const printed = lines(() => announceLaunch("Running with", "gemini", selection, false));
    expect(printed).toHaveLength(2);
    expect(printed[0]).toStartWith("Warning: gemini is deprecated and will be removed in the next major release; use agy (Antigravity CLI)");
    expect(deprecationText("agy")).toBeNull();
  });
});
