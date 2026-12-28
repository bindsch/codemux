// The `defaults` key of the user's config.yaml, and of a project's
// .codemux.yaml.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, getDefaultConfig, loadConfig } from "../src/config.js";
import { ruleModel, unknownSkips } from "../src/config-defaults.js";
import { defaultModelLines, defaultModelsRow } from "../src/doctor-default-models.js";
import { loadProjectDefaults } from "../src/project-defaults.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-defaults-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const load = (text: string) => {
  const path = join(root, "config.yaml");
  writeFileSync(path, text);
  return loadConfig(path);
};
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error("nothing was refused");
};

describe("defaults in config.yaml", () => {
  test("follow takes the newest tested version that is not skipped", () => {
    const { defaults } = load('defaults:\n  claude: { follow: opus, skip: ["5.6"] }\n  codex: { hold: gpt-6-astra }\n  kimi: some-model\n');
    expect(defaults).toEqual({
      claude: { follow: "opus", skip: ["5.6"] }, codex: { hold: "gpt-6-astra" }, kimi: { hold: "some-model" },
    });
    expect(ruleModel("claude", defaults!.claude!)).toBe("claude-opus-5-5");
    expect(ruleModel("claude", { follow: "opus", skip: [] })).toBe("claude-opus-5-6");
    expect(ruleModel("kimi", defaults!.kimi!)).toBe("some-model");
  });

  test("skip alone applies to the shipped family", () => {
    expect(load('defaults:\n  claude: { skip: ["5.6"] }\n').defaults).toEqual({ claude: { follow: "opus", skip: ["5.6"] } });
  });

  test("a skip of a version codemux does not know is accepted", () => {
    const { defaults } = load('defaults:\n  claude: { follow: opus, skip: ["9.9", "5.6"] }\n');
    expect(unknownSkips("claude", defaults!.claude!)).toEqual(["9.9"]);
    expect(unknownSkips("claude", { hold: "x" })).toEqual([]);
  });

  test.each([
    ["defaults: 3\n", "'defaults' must be a mapping"],
    ["defaults:\n  nobody: x\n", "unknown agent 'nobody'"],
    ["defaults:\n  claude: { follow: opus, hold: x }\n", "'hold' cannot be combined"],
    ['defaults:\n  claude: { hold: x, skip: ["5.6"] }\n', "'hold' cannot be combined"],
    ["defaults:\n  claude: { follow: nope }\n", "unknown family 'nope' (known families: opus, sonnet, haiku)"],
    ["defaults:\n  claude: { follow: constructor }\n", "unknown family 'constructor'"],
    ["defaults:\n  claude: { follow: 5 }\n", "'follow' must be a family name"],
    ["defaults:\n  pi: { follow: opus }\n", "no tested models for pi; use 'hold'"],
    ['defaults:\n  opencode: { skip: ["1"] }\n', "'skip' needs 'follow'"],
    ['defaults:\n  claude: { follow: opus, skip: ["5.6", "5.5"] }\n', "leaves no model in the family opus (tested: 5.6, 5.5)"],
    ["defaults:\n  claude: { follow: opus, skip: [5.6] }\n", "version labels in quotes"],
    ["defaults:\n  claude: { follow: opus, skip: all }\n", "'skip' must be a list"],
    // Review of 2.3.6: a padded label matched no version, and a control character reached doctor's output.
    ['defaults:\n  claude: { follow: opus, skip: [" 5.6 "] }\n', "version labels in quotes"],
    ['defaults:\n  claude: { follow: opus, skip: ["x\\u001b[31mRED"] }\n', "version labels in quotes"],
    ["defaults:\n  claude: {}\n", "must be a model name, a mapping"],
    ["defaults:\n  claude: 5\n", "must be a model name, a mapping"],
    ["defaults:\n  claude: { model: x }\n", "unknown setting 'model'"],
    ['defaults:\n  claude: ""\n', "'hold' must be a valid model name"],
    ["defaults:\n  claude: { hold: [x] }\n", "'hold' must be a valid model name"],
    ["defaults:\n  claude: gpt5\n", "the model alias 'gpt5' has no model for claude"],
    ["models:\n  harness-default: { claude: opus }\n", "'harness-default' is reserved"],
  ])("%j is refused", (text, message) => {
    expect(refusal(() => load(text))).toContain(message);
  });
});

describe("defaults in .codemux.yaml", () => {
  const models = getDefaultConfig().models;
  const repository = (): string => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    mkdirSync(join(repo, ".git"));
    return repo;
  };
  const write = (directory: string, text: string): void => writeFileSync(join(directory, ".codemux.yaml"), text);

  test("the nearest file up to the git root applies, and nothing above it", () => {
    const repo = repository();
    write(root, "defaults: { claude: above }\n");
    expect(loadProjectDefaults(join(repo, "a", "b"), models)).toBeNull();
    write(repo, "defaults: { claude: at-root }\n");
    expect(loadProjectDefaults(join(repo, "a", "b"), models))
      .toEqual({ path: join(repo, ".codemux.yaml"), rules: { claude: { hold: "at-root" } } });
    write(join(repo, "a"), "defaults: { claude: nearer }\n");
    expect(loadProjectDefaults(join(repo, "a", "b"), models)?.rules).toEqual({ claude: { hold: "nearer" } });
  });

  test("outside a repository only the working directory itself is read", () => {
    mkdirSync(join(root, "plain"));
    write(root, "defaults: { claude: parent }\n");
    expect(loadProjectDefaults(join(root, "plain"), models)).toBeNull();
    expect(loadProjectDefaults(root, models)?.rules).toEqual({ claude: { hold: "parent" } });
  });

  test("an empty file sets nothing", () => {
    const repo = repository();
    write(repo, "# nothing\n");
    expect(loadProjectDefaults(repo, models)?.rules).toEqual({});
  });

  test.each([
    ["sandboxLoginStore: true\n", "may set only 'defaults', not sandboxLoginStore"],
    ["quota: false\ndefaults: { claude: opus }\n", "may set only 'defaults', not quota"],
    ["models: { x: { claude: opus } }\n", "may set only 'defaults', not models"],
    ["- defaults\n", "the root must be a mapping"],
    ["defaults: [\n", "Could not load project defaults"],
    ["defaults: { claude: --dangerously-skip-permissions }\n", "is not a model name a project file may set"],
    ["defaults: { claude: { hold: 'a b' } }\n", "is not a model name a project file may set"],
    ['"\\u001b[31mred": 1\n', "not ?[31mred"],
  ])("%j is refused", (text, message) => {
    const repo = repository();
    write(repo, text);
    const shown = refusal(() => loadProjectDefaults(repo, models));
    expect(shown).toContain(message);
    expect(shown).not.toMatch(/[\u001b\n]/);
  });

  test("a file over 64 KiB is refused", () => {
    const repo = repository();
    write(repo, `# ${"x".repeat(64 * 1024)}\n`);
    expect(refusal(() => loadProjectDefaults(repo, models))).toContain("exceeds 65536 bytes");
  });

  test("a link out of the repository is refused; one inside it is read", () => {
    const repo = repository();
    writeFileSync(join(root, "outside.yaml"), "defaults: { claude: opus }\n");
    symlinkSync(join(root, "outside.yaml"), join(repo, ".codemux.yaml"));
    expect(refusal(() => loadProjectDefaults(repo, models))).toContain("a link to a place outside the repository");
    writeFileSync(join(repo, "shared.yaml"), "defaults: { claude: opus }\n");
    symlinkSync(join(repo, "shared.yaml"), join(repo, "a", ".codemux.yaml"));
    expect(loadProjectDefaults(join(repo, "a"), models)?.rules).toEqual({ claude: { hold: "opus" } });
  });

  test("a directory in the file's place is refused", () => {
    const repo = repository();
    mkdirSync(join(repo, ".codemux.yaml"));
    expect(refusal(() => loadProjectDefaults(repo, models))).toContain("not a regular file");
  });
});

describe("doctor", () => {
  const clean = { HOME: "/nonexistent-home", PATH: "/usr/bin" };
  test("shows each effective default, its source, and unknown skips", () => {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".codemux.yaml"), "defaults: { codex: gpt-6-luna }\n");
    const config = load('defaults:\n  claude: { follow: opus, skip: ["5.6", "9.9"] }\n  zai: harness-default\n');
    const lines = defaultModelLines(config, root, clean);
    expect(lines).toContain("claude: claude-opus-5-5, user default in config.yaml");
    expect(lines).toContain("codex: gpt-6-luna, project default in .codemux.yaml");
    expect(lines).toContain("kimi: kimi-code/k3.1-pro, codemux default");
    expect(lines).toContain("zai: harness default, user default in config.yaml");
    expect(lines).toContain("opencode: harness default, no codemux default");
    const row = defaultModelsRow(config, root, clean);
    expect(row).toMatchObject({ state: "ok", severity: "ok", remedy: null });
    expect(row.detail).toContain("note: config.yaml skips claude 9.9");
    expect(row.detail).not.toContain("skips claude 5.6");
  });

  // Review of 2.3.6: doctor named a default that no launch passed.
  test("shows what a launch gets when a setting or an override decides", () => {
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex", "config.toml"), 'model_provider = "company"\n');
    const environment = { ...clean, HOME: root, CODEMUX_KIMI_PROVIDER_BASE_URL: "https://p.example", CODEMUX_CODEX_PROVIDER_BASE_URL: "not a url",
      CODEMUX_CLAUDE_PROVIDER_BASE_URL: "https://p.example", CODEMUX_CLAUDE_PROVIDER_API_KEY: "k", CODEMUX_CLAUDE_PROVIDER_MODEL: "vendor-model" };
    const lines = defaultModelLines(getDefaultConfig(), root, environment);
    expect(lines).toContain("claude: vendor-model, provider override");
    expect(lines).toContain("kimi: harness default, the provider override names no model");
    expect(lines.find((line) => line.startsWith("codex: "))).toContain("launches are refused: ");
    const { CODEMUX_CODEX_PROVIDER_BASE_URL: _, ...plain } = environment;
    const setting = "codex: harness default, because of model_provider in codex's config.toml";
    expect(defaultModelLines(getDefaultConfig(), root, plain)).toContain(setting);
    expect(defaultModelsRow(getDefaultConfig(), root, plain).detail).toContain(setting);
  });

  test("reports a project file that launches refuse", () => {
    writeFileSync(join(root, ".codemux.yaml"), "quota: false\n");
    expect(defaultModelsRow(getDefaultConfig(), root)).toMatchObject({ state: "invalid", severity: "broken" });
    expect(defaultModelLines(getDefaultConfig(), root)[0]).toContain("may set only 'defaults'");
  });
});
