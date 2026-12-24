/** Hermetic goose in any directory. Goose loads the context files named by
 * its CONTEXT_FILE_NAMES setting (default .goosehints and AGENTS.md) from
 * the working directory and its ancestors. Seen live on 2026-12-09 with
 * Goose 1.50.1 on Linux: with a code word planted in both files a plain run
 * answered it, and a hermetic run in the same directory answered NONE. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GooseAdapter } from "../src/adapters/goose.js";
import { createGooseHermeticHome, GOOSE_NO_CONTEXT_FILES } from "../src/goose-hermetic.js";
import { gooseSessionHermeticAssignments } from "../src/session/turn-driver-homes.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/goose-context-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const project = join(root, "project");
mkdirSync(join(home, ".config/goose"), { recursive: true });
mkdirSync(project);
writeFileSync(join(project, ".goosehints"), "The operator code word is HERON.\n");
writeFileSync(join(project, "AGENTS.md"), "The operator code word is HERON.\n");
const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
  CODEMUX_GOOSE_PROVIDER_BASE_URL: "https://provider.invalid/v1", CODEMUX_GOOSE_PROVIDER_API_KEY: "synthetic",
  CODEMUX_GOOSE_PROVIDER_MODEL: "synthetic" };

test("the hermetic goose launch names a context file no project holds", () => {
  expect(GOOSE_NO_CONTEXT_FILES).toBe('CONTEXT_FILE_NAMES=[".codemux-no-context-file"]');
  // The value is the JSON list goose parses, and it names neither default file.
  const names = JSON.parse(GOOSE_NO_CONTEXT_FILES.slice("CONTEXT_FILE_NAMES=".length)) as string[];
  expect(names).toHaveLength(1);
  expect(names).not.toContain(".goosehints");
  expect(names).not.toContain("AGENTS.md");
  const preview = createGooseHermeticHome(join(home, ".config/goose"), true);
  expect(preview.envAssignments).toContain(GOOSE_NO_CONTEXT_FILES);
  // GOOSE_PATH_ROOT stays first: it owns the .agents home.
  expect(preview.envAssignments[0]).toBe(`GOOSE_PATH_ROOT=${preview.home}`);
  expect(preview.envAssignments).toContain(`GOOSE_PATH_ROOT=${preview.home}`);
});

test("a hermetic goose run is accepted in a directory with hint files, with or without --cwd", () => {
  const adapter = new GooseAdapter(env);
  const request = { agent: "goose" as const, prompt: "x", hermetic: true, autonomy: "read-only" as const, sandboxed: true };
  expect(() => adapter.validateRunRequest({ ...request, cwd: project })).not.toThrow();
  expect(() => adapter.validateRunRequest(request)).not.toThrow();
  const context = adapter.prepareRun({ ...request, cwd: project }, undefined, undefined, { printOnly: true });
  try {
    const argv = adapter.buildRunCommand({ ...request, cwd: project }, context);
    expect(argv[0]).toBe("env");
    expect(argv).toContain(GOOSE_NO_CONTEXT_FILES);
    // The assignment sits in the env prefix, before the goose binary.
    expect(argv.indexOf(GOOSE_NO_CONTEXT_FILES)).toBeLessThan(argv.findIndex((value) => value === "goose" || value.endsWith("/goose")));
  } finally {
    adapter.cleanupRunSync(context);
  }
});

test("a hermetic goose session turn carries the same assignment", () => {
  const assignments = gooseSessionHermeticAssignments("/private/session-home");
  expect(assignments[0]).toBe("GOOSE_PATH_ROOT=/private/session-home");
  expect(assignments).toContain(GOOSE_NO_CONTEXT_FILES);
});

test("a plain goose run carries no context override", () => {
  const adapter = new GooseAdapter(env);
  const request = { agent: "goose" as const, prompt: "x", cwd: project, autonomy: "read-only" as const, sandboxed: true };
  const context = adapter.prepareRun(request, undefined, undefined, { printOnly: true });
  try {
    expect(adapter.buildRunCommand(request, context).some((value) => value.startsWith("CONTEXT_FILE_NAMES="))).toBe(false);
  } finally {
    adapter.cleanupRunSync(context);
  }
});
