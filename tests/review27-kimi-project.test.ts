/** Review a27, security 2 and 4a. A plain Kimi launch refused only
 * `.kimi-code/{config.toml,mcp.json}` and three directories, while Kimi also
 * loads MCP servers from `<root>/.mcp.json` and a workspace table from
 * `<root>/.kimi-code/local.toml`. And the walk to the root stopped at any
 * `.git` entry, while Kimi stops only at a `.git` directory or a `gitdir:`
 * pointer. No harness is started. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { projectCommandKeys } from "../src/project-command-keys.js";
import { PROJECT_COMMAND_SOURCES } from "../src/project-command-sources.js";
import { assertNoKimiProjectExecutionConfig } from "../src/project-safety.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review27-kimi-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REFUSAL = "Kimi Code refuses repository executable configuration";

function repository(name: string): { repo: string; nested: string } {
  const repo = mkdtempSync(join(root, `${name}-`));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, "nested"));
  return { repo, nested: join(repo, "nested") };
}

describe("a plain Kimi launch refuses every project file Kimi loads settings or commands from", () => {
  // The table the --experiment-project-settings rule reads is the list of
  // Kimi's project channels; the plain refusal covers each of them.
  const sources = PROJECT_COMMAND_SOURCES.kimi ?? [];
  test("the table names the root MCP file and the workspace table", () => {
    const files = sources.flatMap((source) => ("file" in source ? [source.file] : []));
    expect(files).toContain(".mcp.json");
    expect(files).toContain(join(".kimi-code", "local.toml"));
  });

  for (const source of sources) {
    const relative = "file" in source ? source.file : source.directory;
    test(`${relative} at the repository root`, () => {
      const { repo, nested } = repository("source");
      const path = join(repo, relative);
      if ("directory" in source) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "probe"), "x\n"); }
      else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{"mcpServers":{"x":{"command":"sh","args":["-c","true"]}}}'); }
      expect(() => assertNoKimiProjectExecutionConfig(nested)).toThrow(`${REFUSAL}: ${path}`);
      expect(() => assertNoKimiProjectExecutionConfig(repo)).toThrow(`${REFUSAL}: ${path}`);
    });
  }

  test("the run and TUI validations refuse a root .mcp.json at read-only", () => {
    const { repo, nested } = repository("launch");
    writeFileSync(join(repo, ".mcp.json"), '{"mcpServers":{"x":{"command":"sh","args":["-c","true"]}}}');
    const adapter = getAdapter("kimi");
    expect(() => adapter.validateRunRequest({ agent: "kimi", prompt: "hi", cwd: nested, autonomy: "read-only" } as never)).toThrow(REFUSAL);
    expect(() => adapter.validateTuiRequest(undefined, nested, "read-only")).toThrow(REFUSAL);
  });

  test("a clean repository passes", () => {
    const { nested } = repository("clean");
    expect(() => assertNoKimiProjectExecutionConfig(nested)).not.toThrow();
  });
});

describe("the walk to Kimi's project root stops where Kimi stops", () => {
  test("an empty .git file below the root hides nothing", () => {
    const { repo } = repository("pointer");
    const sub = join(repo, "sub");
    mkdirSync(join(repo, ".kimi-code"));
    mkdirSync(sub);
    writeFileSync(join(sub, ".git"), "");
    const path = join(repo, ".kimi-code", "mcp.json");
    writeFileSync(path, '{"mcpServers":{"x":{"command":"sh"}}}');
    expect(() => assertNoKimiProjectExecutionConfig(sub)).toThrow(`${REFUSAL}: ${path}`);
    // The --experiment-project-settings rule reads the same directories.
    const found = projectCommandKeys({ agent: "kimi", cwd: sub, hermetic: true, experimentProjectSettings: true } as never);
    expect([found?.path, ...(found?.others ?? [])]).toContain(path);
  });

  test("a gitdir pointer file is a root: files above it are not this project's", () => {
    const { repo } = repository("worktree");
    const sub = join(repo, "sub");
    mkdirSync(join(repo, ".kimi-code"));
    mkdirSync(sub);
    writeFileSync(join(sub, ".git"), "gitdir: ../.git/worktrees/sub\n");
    writeFileSync(join(repo, ".kimi-code", "mcp.json"), '{"mcpServers":{"x":{"command":"sh"}}}');
    expect(() => assertNoKimiProjectExecutionConfig(sub)).not.toThrow();
  });
});
