import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GooseAdapter } from "../src/adapters/goose.js";
import {
  GOOSE_ADDITIONAL_CONFIG_ENV, GOOSE_NO_SKILLS_CONFIG, ensureGooseNoSkillsConfig, gooseNoSkillsConfigPath, gooseNoWebConfigFiles,
} from "../src/goose-no-web.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { agentsSupporting } from "../src/parity/index.js";

// `--no-web` on goose 1.50.1 turns the skills extension off, because the
// extension lists a bundled web-search skill. Live on 2026-12-11 (Linux,
// requests recorded by a loopback stand-in provider): a default run's
// request declared the 18 tools below and its system prompt had a skills
// section with a web-search line; a `--no-web` run's request declared the
// same list without load_skill and had no skills section, on a plain and
// on a hermetic run.
const DEFAULT_TOOLS = ["analyze", "apps__create_app", "apps__delete_app", "apps__iterate_app", "apps__list_apps", "delegate", "edit",
  "extensionmanager__list_resources", "extensionmanager__manage_extensions", "extensionmanager__read_resource",
  "extensionmanager__search_available_extensions", "load", "load_skill", "read_image", "shell", "todo__todo_write", "tree", "write"];

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function fixture(environment: Record<string, string> = {}) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const home = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/goose-no-web-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, ".config", "goose");
  mkdirSync(config, { recursive: true });
  const adapter = new GooseAdapter({ HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: "", ...environment });
  return { home, config, adapter, layer: gooseNoSkillsConfigPath(config) };
}
const base = { agent: "goose", prompt: "p", autonomy: "high", sandboxed: true } as const;

describe("goose --no-web", () => {
  test("the cell is declared supported, with the cost in its note", () => {
    const cell = RUN_DECLARATIONS.goose["run.no-web"];
    expect(cell.state).toBe("supported");
    if (cell.state === "supported") expect(cell.note).toContain("the operator's own skills included");
    expect(agentsSupporting("run.no-web")).toContain("goose");
    expect(DEFAULT_TOOLS.filter((name) => /web|fetch|url|browse|scrape|http/i.test(name))).toEqual([]);
    expect(DEFAULT_TOOLS).toContain("load_skill");
  });

  test("the layer turns the skills extension off and nothing else", () => {
    expect(GOOSE_NO_SKILLS_CONFIG.split("\n").filter((line) => !line.startsWith("#") && line !== "")).toEqual([
      "extensions:", "  skills:", "    enabled: false", "    type: platform", "    name: skills",
      "    description: Load and use skills", "    bundled: true", "    available_tools: []",
    ]);
  });

  test("a --no-web run writes the layer once and names it in the environment; other runs do neither", () => {
    const { config, adapter, layer } = fixture();
    const request = { ...base, web: false };
    expect(adapter.getRunEnv(base)[GOOSE_ADDITIONAL_CONFIG_ENV]).toBeUndefined();
    cleanup.push(() => adapter.cleanupRunSync(adapter.prepareRun(base)));
    expect(existsSync(layer)).toBe(false);
    const preview = adapter.prepareRun(request, undefined, undefined, { printOnly: true });
    adapter.cleanupRunSync(preview);
    expect(existsSync(layer)).toBe(false);
    for (let run = 0; run < 2; run++) adapter.cleanupRunSync(adapter.prepareRun(request));
    expect(layer).toBe(join(config, ".codemux", "no-skills.yaml"));
    expect(readFileSync(layer, "utf8")).toBe(GOOSE_NO_SKILLS_CONFIG);
    expect(lstatSync(layer).mode & 0o777).toBe(0o600);
    expect(adapter.getRunEnv(request)[GOOSE_ADDITIONAL_CONFIG_ENV]).toBe(layer);
    // The launch itself is unchanged: the carrier is the environment.
    expect(adapter.buildRunCommand(request)).toEqual(adapter.buildRunCommand(base));
  });

  test("the operator's own layers stay, before codemux's, in goose's colon-separated list", () => {
    const { adapter, layer } = fixture({ [GOOSE_ADDITIONAL_CONFIG_ENV]: "/etc/goose/team.yaml" });
    expect(adapter.getRunEnv({ ...base, web: false })[GOOSE_ADDITIONAL_CONFIG_ENV]).toBe(`/etc/goose/team.yaml:${layer}`);
    expect(gooseNoWebConfigFiles("/c", undefined)).toBe("/c/.codemux/no-skills.yaml");
  });

  test("a different file at the layer's path is refused, never replaced", () => {
    const { config, layer } = fixture();
    mkdirSync(join(config, ".codemux"), { recursive: true });
    writeFileSync(layer, "extensions: {}\n");
    expect(() => ensureGooseNoSkillsConfig(config)).toThrow("is not the configuration layer codemux writes");
    expect(readFileSync(layer, "utf8")).toBe("extensions: {}\n");
  });
});
