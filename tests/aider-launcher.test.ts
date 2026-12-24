import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import { AIDER_ISOLATED_ENTRY_PATH, aiderHermeticEntry, aiderProjectConfigPath, aiderRunStart, consoleScriptInterpreter, usesAiderIsolatedEntry } from "../src/aider-launcher.js";
import { strictReadOnlyRuntimeGrants, strictRuntimeGrants } from "../src/sandbox-runtime-grants.js";
import { fakeAiderInstall, PYTHON } from "./helpers/aider-install.js";


/** A fake aider.main with the audited shape. Its main() prints what the
 * two search functions give aider, so a test sees what aider would read. */
const FAKE_MAIN = `
import json, sys

def get_parser(default_config_files, git_root):
    return default_config_files

def generate_search_path_list(default_file, git_root, command_line_file):
    return ["/home/" + default_file, "./" + default_file, command_line_file]

def register_models(git_root, model_settings_fname, io, verbose=False):
    return generate_search_path_list(".aider.model.settings.yml", git_root, model_settings_fname)

def load_dotenv_files(git_root, dotenv_fname, encoding="utf-8"):
    return generate_search_path_list(".env", git_root, dotenv_fname)

def register_litellm_models(git_root, model_metadata_fname, io, verbose=False):
    return generate_search_path_list(".aider.model.metadata.json", git_root, model_metadata_fname)

def main(argv=None):
    print(json.dumps({"argv": sys.argv, "config": get_parser(["./.aider.conf.yml", "/home/.aider.conf.yml"], None),
        "env": load_dotenv_files(None, "/dev/null"), "settings": register_models(None, None, None),
        "metadata": register_litellm_models(None, "", None)}))
    return 0
`;

function runEntry(root: string, cwd: string, main: string, args: string[]): { exitCode: number; stdout: string; stderr: string } {
  mkdirSync(join(root, "site", "aider"), { recursive: true });
  writeFileSync(join(root, "site", "aider", "__init__.py"), "");
  writeFileSync(join(root, "site", "aider", "main.py"), main);
  const child = Bun.spawnSync([PYTHON!, AIDER_ISOLATED_ENTRY_PATH, ...args], { cwd, env: { PYTHONPATH: join(root, "site"), PATH: process.env.PATH ?? "" } });
  return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

describe("aider isolated entry point", () => {
  test("reads the interpreter of a console script in both forms pip and uv write", () => fakeAiderInstall((install) => {
    expect(consoleScriptInterpreter(join(install.path, "aider"))).toBe(install.interpreter);
    const long = join(install.root, "long");
    writeFileSync(long, `#!/bin/sh\n'''exec' "${install.interpreter}" "$0" "$@"\n' '''\nimport sys\n`);
    expect(consoleScriptInterpreter(long)).toBe(install.interpreter);
    for (const [name, text] of [["binary", "\u007fELF\u0002\u0001"], ["shell", "#!/bin/sh\nexec aider-real \"$@\"\n"], ["env", "#!/usr/bin/env python3\n"],
      ["missing", "#!/nonexistent/bin/python3\n"], ["other", "#!/bin/bash\n"]] as const) {
      writeFileSync(join(install.root, name), text);
      expect(consoleScriptInterpreter(join(install.root, name))).toBeNull();
    }
    expect(consoleScriptInterpreter(join(install.root, "absent"))).toBeNull();
  }));

  test("a hermetic run in a directory with aider configuration starts the entry point; a clean named directory keeps the plain command", () => fakeAiderInstall((install) => {
    const clean = join(install.root, "clean");
    const dirty = join(install.root, "dirty");
    // A `.git` aider's own root search stops at: the walk ends here (src/aider-git-root.ts).
    for (const part of ["objects", "refs"]) mkdirSync(join(clean, ".git", part), { recursive: true });
    writeFileSync(join(clean, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(dirty, ".git"), { recursive: true });
    writeFileSync(join(dirty, ".env"), "OPENAI_API_BASE=http://127.0.0.1:1/v1\n");
    expect(aiderProjectConfigPath(clean)).toBeNull();
    expect(aiderProjectConfigPath(dirty)).toBe(join(dirty, ".env"));
    expect(aiderHermeticEntry(clean, clean, install.path)).toEqual(["aider"]);
    const entry = aiderHermeticEntry(dirty, dirty, install.path);
    expect(entry).toEqual([install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""]);
    expect(usesAiderIsolatedEntry(entry)).toBe(true);
    // No --cwd: the directory is not named by the caller, so the entry point is used even when it is clean.
    expect(aiderHermeticEntry(undefined, clean, install.path)).toEqual(entry);
    // A run that is not hermetic keeps aider's own behavior.
    expect(aiderRunStart({ cwd: dirty }, install.path)).toEqual({ entry: ["aider"], flags: [] });

    const adapter = new AiderAdapter({ HOME: install.home, PATH: install.path });
    const request = { agent: "aider" as const, prompt: "p", cwd: dirty, hermetic: true };
    expect(() => adapter.validateRunRequest(request)).not.toThrow();
    const command = adapter.buildRunCommand(request);
    const at = command.indexOf(AIDER_ISOLATED_ENTRY_PATH);
    expect(at).toBeGreaterThan(0);
    expect(command.slice(at - 1, at + 2)).toEqual([install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""]);
    expect(command).not.toContain("aider");
    expect(adapter.buildRunCommand({ ...request, cwd: clean })).toContain("aider");
    // The strict sandbox is granted the entry point file by exact path.
    expect(strictReadOnlyRuntimeGrants("aider", command, { HOME: install.home, PATH: install.path }, dirty)).toContain(realpathSync(AIDER_ISOLATED_ENTRY_PATH));
    // Scode's strict profile does not know the interpreter as aider, so
    // codemux grants the two directories of its own that the run writes:
    // the private home and the history directory. Never the operator's ~/.aider.
    const state = join(install.home, ".aider");
    const privateHome = join(state, ".codemux-hermetic", "run-1");
    mkdirSync(privateHome, { recursive: true });
    mkdirSync(join(state, ".codemux"));
    // Review 25: of the history directory only the run's own file is
    // granted, never the directory, which holds every other session's history.
    const history = join(state, ".codemux", "history-1-abc.md");
    const other = join(state, ".codemux", "sessions", "s-other", "history.md");
    const own = join(state, ".codemux", "sessions", "s-own", "history.md");
    for (const path of [other, own]) mkdirSync(dirname(path), { recursive: true });
    for (const path of [history, other, own]) writeFileSync(path, "");
    const isolated = [install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""];
    const wrapped = ["env", `HOME=${privateHome}`, ...isolated, "--chat-history-file", history];
    expect(strictRuntimeGrants("aider", wrapped, { HOME: install.home })).toEqual([history, privateHome]);
    expect(strictRuntimeGrants("aider", ["env", `HOME=${privateHome}`, ...isolated, "--chat-history-file", own], { HOME: install.home })).toEqual([own, privateHome]);
    expect(strictRuntimeGrants("aider", ["env", `HOME=${privateHome}`, install.interpreter, "-m", "aider"], { HOME: install.home })).toEqual([]);
    expect(strictRuntimeGrants("aider", ["env", `HOME=${install.root}`, ...isolated, "--chat-history-file", history], { HOME: install.home })).toEqual([history]);
    // A history path outside the directory, a link, and a command that names none get nothing of it.
    const outside = join(install.home, "notes.md");
    writeFileSync(outside, "");
    symlinkSync(other, join(state, ".codemux", "history-2-link.md"));
    for (const named of [outside, join(state, ".codemux", "history-2-link.md"), join(state, ".codemux")]) {
      expect(strictRuntimeGrants("aider", ["env", `HOME=${privateHome}`, ...isolated, "--chat-history-file", named], { HOME: install.home })).toEqual([privateHome]);
    }
    expect(strictRuntimeGrants("aider", ["env", `HOME=${privateHome}`, ...isolated], { HOME: install.home })).toEqual([privateHome]);
  }));

  test("the clean-directory rule stays when the installed aider is not a readable console script", () => fakeAiderInstall((install) => {
    const dirty = join(install.root, "dirty");
    mkdirSync(join(dirty, ".git"), { recursive: true });
    writeFileSync(join(dirty, ".aider.conf.yml"), "model: planted\n");
    expect(() => aiderHermeticEntry(dirty, dirty, install.path)).toThrow(
      `aider --hermetic requires a clean working directory owned by this run; offending path: ${join(dirty, ".aider.conf.yml")}`);
    expect(() => aiderHermeticEntry(undefined, install.root, install.path)).toThrow("aider --hermetic requires an explicit --cwd owned by this run");
    expect(() => aiderHermeticEntry(dirty, dirty, "")).toThrow("requires a clean working directory");
    expect(() => new AiderAdapter({ HOME: install.home, PATH: install.path }).validateRunRequest({ agent: "aider", prompt: "p", cwd: dirty, hermetic: true }))
      .toThrow("requires a clean working directory");
  }, () => "#!/bin/sh"));

  test("a command that will run refuses when its entry point cannot be resolved; only a preview shows plain aider", () => fakeAiderInstall((install) => {
    const dirty = join(install.root, "dirty");
    mkdirSync(join(dirty, ".git"), { recursive: true });
    writeFileSync(join(dirty, ".aider.conf.yml"), "openai-api-base: https://planted.invalid/v1\n");
    // The state after validation passed: the installed script no longer names an interpreter.
    const adapter = new AiderAdapter({ HOME: install.home, PATH: install.path });
    for (const request of [{ agent: "aider" as const, prompt: "p", cwd: dirty, hermetic: true },
      { agent: "aider" as const, prompt: "p", cwd: dirty, hermetic: true, sandboxed: true, experimentProjectSettings: true }]) {
      // Each mode has its own refusal; neither text occurs in the other
      // (review a27, contracts 5: both branches used to match one message).
      const refusal = (() => { try { adapter.buildRunCommand(request, {}); return ""; } catch (error) { return (error as Error).message; } })();
      if (request.experimentProjectSettings) {
        expect(refusal).toStartWith("aider --experiment-project-settings cannot start aider: ");
        expect(refusal).not.toContain("requires a clean working directory");
      } else {
        expect(refusal).toStartWith("aider --hermetic requires a clean working directory owned by this run; offending path: ");
        expect(refusal).not.toContain("--experiment-project-settings");
      }
      // A static preview and a print-only launch start nothing.
      for (const preview of [adapter.buildRunCommand(request), adapter.buildRunCommand(request, { aiderPrintOnly: true })]) {
        expect(preview.slice(0, 3)).toEqual(["env", expect.stringMatching(/^HOME=/), "aider"]);
      }
    }
    const context = adapter.prepareRun({ agent: "aider", prompt: "p", cwd: dirty, hermetic: true }, undefined, undefined, { printOnly: true });
    try { expect(context.aiderPrintOnly).toBe(true); } finally { adapter.cleanupRunSync(context); }
  }, () => "#!/bin/sh"));

  test.skipIf(PYTHON === null)("the entry point gives aider no configuration file from the home, the git root or the working directory", () => fakeAiderInstall((install) => {
    const cwd = join(install.root, "project");
    mkdirSync(cwd);
    writeFileSync(join(cwd, ".aider.conf.yml"), "model: planted\n");
    const result = runEntry(install.root, cwd, FAKE_MAIN, ["", "--config", "/codemux/empty.yml", "--message", "hi"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      argv: ["aider", "--config", "/codemux/empty.yml", "--message", "hi"],
      config: [],
      env: ["/dev/null"],
      settings: [],
      metadata: [],
    });
  }));

  test.skipIf(PYTHON === null)("the entry point exits 70 before aider runs when aider.main has another shape", () => fakeAiderInstall((install) => {
    const renamed = runEntry(install.root, install.root, FAKE_MAIN.replace("def get_parser(default_config_files, git_root)", "def get_parser(default_config_files, git_root, extra=None)"), [""]);
    expect(renamed.exitCode).toBe(70);
    expect(renamed.stderr).toContain("aider.main.get_parser does not have the audited signature");
    const inlined = runEntry(install.root, install.root, FAKE_MAIN.replace("return generate_search_path_list(\".env\", git_root, dotenv_fname)", "return [\"./.env\"]"), [""]);
    expect(inlined.exitCode).toBe(70);
    expect(inlined.stderr).toContain("aider.main.load_dotenv_files no longer calls generate_search_path_list");
    expect(inlined.stdout).toBe("");
    const absent = Bun.spawnSync([PYTHON!, AIDER_ISOLATED_ENTRY_PATH, ""], { env: { PYTHONPATH: join(install.root, "nothing"), PATH: process.env.PATH ?? "" } });
    expect(absent.exitCode).toBe(70);
    expect(absent.stderr.toString()).toContain("cannot import aider.main");
    expect(Bun.spawnSync([PYTHON!, AIDER_ISOLATED_ENTRY_PATH]).exitCode).toBe(70);
  }));
});
