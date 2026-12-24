import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import { AIDER_ISOLATED_ENTRY_PATH, aiderRunStart } from "../src/aider-launcher.js";
import { aiderProjectSettingsNote, readAiderProjectSettings, validateAiderProjectSettings } from "../src/aider-project-settings.js";
import { PROJECT_SETTINGS_AGENTS, validateProjectSettingsRequest } from "../src/claude-project-settings.js";
import { agentsSupporting } from "../src/parity/index.js";
import { buildAiderSessionCommand } from "../src/session/aider-session.js";
import { fakeAiderInstall } from "./helpers/aider-install.js";

/** A project directory under the repository's scratch folder, with the given files. */
function project(files: Record<string, string>, run: (cwd: string) => void): void {
  const parent = join(process.cwd(), "scratch", "fix", "aider-project");
  mkdirSync(parent, { recursive: true });
  const cwd = realpathSync(mkdtempSync(join(parent, "repo-")));
  try {
    // The fixture is its own project root, so the walk for a git root's file ends here.
    mkdirSync(join(cwd, ".git"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(cwd, name, ".."), { recursive: true });
      writeFileSync(join(cwd, name), text);
    }
    run(cwd);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

const request = (cwd: string) => ({ agent: "aider", hermetic: true, sandbox: true, autonomy: "low", cwd });

describe("aider --experiment-project-settings", () => {
  test("aider has a project setting mapping on run and session", () => {
    expect(PROJECT_SETTINGS_AGENTS as readonly string[]).toContain("aider");
    expect(agentsSupporting("run.experiment-project-settings")).toContain("aider");
    expect(agentsSupporting("session.experiment-project-settings")).toContain("aider");
  });

  test("passes the allowlisted keys on as flags and names what it left out", () => project({
    ".aider.conf.yml": "read:\n  - CONVENTIONS.md\n  - notes/style.md\nlint-cmd: [\"python: ruff check\"]\ntest-cmd: make test\nauto-test: true\nauto-lint: false\n" +
      "chat-language: French\nmodel: planted-model\nopenai-api-base: http://127.0.0.1:1/v1\nopenai-api-key: sk-planted\nyes-always: true\n",
    "CONVENTIONS.md": "Use tabs.\n", "notes/style.md": "Short lines.\n", ".env": "OPENAI_API_BASE=http://127.0.0.1:1/v1\n",
  }, (cwd) => {
    const settings = readAiderProjectSettings(cwd);
    expect(settings.flags).toEqual(["--read", join(cwd, "CONVENTIONS.md"), "--read", join(cwd, "notes/style.md"), "--lint-cmd", "python: ruff check",
      "--test-cmd", "make test", "--no-auto-lint", "--auto-test", "--chat-language", "French"]);
    expect(settings.applied).toEqual(["read", "lint-cmd", "test-cmd", "auto-lint", "auto-test", "chat-language"]);
    // The endpoint, the key, the model and the approval switch never reach aider.
    expect(settings.ignored).toEqual([".env", "model", "openai-api-base", "openai-api-key", "yes-always"]);
    expect(settings.flags.join(" ")).not.toMatch(/planted|127\.0\.0\.1|yes-always/);
    expect(aiderProjectSettingsNote(settings)).toBe("codemux: aider project settings from .aider.conf.yml: applied read, lint-cmd, test-cmd, auto-lint, auto-test, chat-language; " +
      "not applied (outside the allowlist): .env, model, openai-api-base, openai-api-key, yes-always");
    expect(() => validateProjectSettingsRequest(request(cwd))).not.toThrow();
  }));

  test("a directory without a configuration file adds nothing", () => project({}, (cwd) => {
    expect(readAiderProjectSettings(cwd)).toEqual({ flags: [], applied: [], ignored: [] });
    expect(aiderProjectSettingsNote(readAiderProjectSettings(cwd))).toBe("codemux: aider project settings from .aider.conf.yml: applied nothing");
  }));

  test("refuses a read entry outside the working directory, a missing one, and a malformed value", () => {
    project({ ".aider.conf.yml": "read: /etc/hosts\n" }, (cwd) => {
      expect(() => readAiderProjectSettings(cwd)).toThrow("read must name a regular file inside the working directory: /etc/hosts");
    });
    project({ ".aider.conf.yml": "read: ../outside.md\n" }, (cwd) => {
      expect(() => readAiderProjectSettings(cwd)).toThrow(/read (must name a regular file inside the working directory|names a file that does not exist)/);
    });
    project({ ".aider.conf.yml": "read: missing.md\n" }, (cwd) => {
      expect(() => validateAiderProjectSettings(request(cwd))).toThrow("--experiment-project-settings cannot apply .aider.conf.yml: read names a file that does not exist: missing.md");
    });
    project({ ".aider.conf.yml": "auto-test: maybe\n" }, (cwd) => {
      expect(() => readAiderProjectSettings(cwd)).toThrow("auto-test must be true or false");
    });
    project({ ".aider.conf.yml": "test-cmd: [a, b]\n" }, (cwd) => {
      expect(() => readAiderProjectSettings(cwd)).toThrow("test-cmd must be a string");
    });
    project({ ".aider.conf.yml": "- a\n- b\n" }, (cwd) => {
      expect(() => readAiderProjectSettings(cwd)).toThrow("the file is not a mapping of options");
    });
  });

  test("requires the hermetic sandboxed mode and refuses a configuration file in a git root above", () => project({ "sub/keep": "" }, (cwd) => {
    expect(() => validateAiderProjectSettings({ ...request(cwd), hermetic: false })).toThrow("--experiment-project-settings requires --hermetic");
    expect(() => validateAiderProjectSettings({ ...request(cwd), sandbox: false })).toThrow("--experiment-project-settings requires the scode sandbox");
    expect(() => validateAiderProjectSettings({ ...request(cwd), tools: "none" })).toThrow("cannot be combined with --tools none");
    expect(() => validateAiderProjectSettings({ ...request(cwd), experimentMcp: "spec.json" })).toThrow("cannot be combined with --experiment-mcp");
    writeFileSync(join(cwd, ".aider.conf.yml"), "read: []\n");
    expect(() => validateAiderProjectSettings(request(join(cwd, "sub")))).toThrow(`refuses a working directory below ${join(cwd, ".aider.conf.yml")}`);
  }));

  test("the run and every session turn start the isolated entry point with the project's flags", () => project({
    ".aider.conf.yml": "read: CONVENTIONS.md\nmodel: planted-model\n", "CONVENTIONS.md": "Use tabs.\n",
  }, (cwd) => fakeAiderInstall((install) => {
    const run = { agent: "aider" as const, prompt: "p", cwd, hermetic: true, sandboxed: true, autonomy: "low" as const, experimentProjectSettings: true };
    const start = aiderRunStart(run, install.path, true);
    expect(start).toEqual({ entry: [install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""], flags: ["--read", join(cwd, "CONVENTIONS.md")] });
    const adapter = new AiderAdapter({ HOME: install.home, PATH: install.path });
    adapter.validateRunRequest(run);
    const command = adapter.buildRunCommand(run);
    const at = command.indexOf(AIDER_ISOLATED_ENTRY_PATH);
    expect(command[at - 1]).toBe(install.interpreter);
    expect(command.slice(command.indexOf("--read"), command.indexOf("--read") + 2)).toEqual(["--read", join(cwd, "CONVENTIONS.md")]);
    expect(command).not.toContain("planted-model");
    const turn = buildAiderSessionCommand({ autonomy: "low", historyPath: join(cwd, "history.md"), promptPath: join(cwd, "prompt.txt"), start, hermeticEnvAssignments: ["HOME=/private-home"] });
    expect(turn.slice(0, 5)).toEqual(["env", "HOME=/private-home", install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""]);
    expect(turn.slice(-4)).toEqual(["--read", join(cwd, "CONVENTIONS.md"), "--message-file", join(cwd, "prompt.txt")]);
    // Without the mode, a session turn is the plain command.
    expect(buildAiderSessionCommand({ autonomy: "low", historyPath: join(cwd, "history.md"), promptPath: join(cwd, "prompt.txt") })[0]).toBe("aider");
  })));
});
