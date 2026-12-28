/** Review a27, security 3, 4b and 4c, and correctness 7. No harness is started. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiderHermeticEntry } from "../src/aider-launcher.js";
import { pathEntersRoot, resolveTrustedCommand, resolveTrustedExecutable } from "../src/executable-security.js";
import { createCodexHermeticHome, PARENT_DIR_NAME } from "../src/hermetic-home.js";
import { ownDirectoryUnder as openhandsDirectoryUnder } from "../src/openhands-private-dirs.js";
import { ownDirectoryUnder } from "../src/own-directory.js";
import { resolveLitellm, runLitellmHelper, setLitellmResolverForTests } from "../src/own-route-litellm.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review27-security-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The real helper one test installs is not left in place for the files that run after this one.
afterEach(() => setLitellmResolverForTests(null));
const fresh = (name: string): string => mkdtempSync(join(root, `${name}-`));
function tool(directory: string, name: string, text = "#!/bin/sh\nexit 0\n"): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}
const INSIDE = "binary must not be inside the execution working directory";

describe("security 3: a harness reached through the working directory is refused, wherever its link leads", () => {
  test("a link in the project that points at a trusted program outside it", () => {
    const project = fresh("project");
    const outside = tool(fresh("outside"), "real-tool");
    mkdirSync(join(project, "bin"));
    symlinkSync(outside, join(project, "bin", "opencode"));
    // The file itself passes every check; only the way to it is the project's.
    expect(resolveTrustedExecutable(outside, "opencode", project)).toBe(outside);
    expect(() => resolveTrustedExecutable(join(project, "bin", "opencode"), "opencode", project)).toThrow(INSIDE);
    expect(() => resolveTrustedCommand(["opencode", "run"], "opencode", project, join(project, "bin"))).toThrow(INSIDE);
    expect(() => resolveTrustedCommand(["env", "A=b", "opencode"], "opencode", project, `/usr/bin:/bin:${join(project, "bin")}`)).toThrow(INSIDE);
  });

  test("a PATH directory outside the project that is a link into it", () => {
    const project = fresh("project");
    const outside = tool(fresh("outside"), "real-tool");
    mkdirSync(join(project, "bin"));
    symlinkSync(outside, join(project, "bin", "opencode"));
    const linked = join(fresh("path"), "bin");
    symlinkSync(join(project, "bin"), linked);
    expect(() => resolveTrustedCommand(["opencode"], "opencode", project, linked)).toThrow(INSIDE);
  });

  test("a chain of links that passes through the project", () => {
    const project = fresh("project");
    const outside = tool(fresh("outside"), "real-tool");
    symlinkSync(outside, join(project, "hop"));
    const entry = join(fresh("path"), "opencode");
    symlinkSync(join(project, "hop"), entry);
    expect(pathEntersRoot(entry, project)).toBe(true);
    expect(() => resolveTrustedExecutable(entry, "opencode", project)).toThrow(INSIDE);
  });

  test("links that stay outside the project are followed as before", () => {
    const project = fresh("project");
    const outside = tool(fresh("outside"), "real-tool");
    const entry = join(fresh("path"), "opencode");
    symlinkSync(outside, entry);
    expect(pathEntersRoot(entry, project)).toBe(false);
    expect(resolveTrustedExecutable(entry, "opencode", project)).toBe(outside);
  });
});

describe("security 4b: aider's interpreter is never the working directory's", () => {
  /** A project with a virtual environment whose python is a link to a trusted interpreter outside it. */
  function projectWithEnvironment(): { project: string; bin: string; python: string } {
    const project = fresh("project");
    const real = tool(fresh("base"), "python3");
    const bin = join(project, ".venv", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(project, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
    symlinkSync(real, join(bin, "python3"));
    return { project, bin, python: join(bin, "python3") };
  }

  test("the isolated entry point refuses an aider script or interpreter inside the working directory", () => {
    const { project, bin, python } = projectWithEnvironment();
    tool(bin, "aider", `#!${python}\nimport sys\n`);
    expect(() => aiderHermeticEntry(project, project, bin, true)).toThrow(/the aider command on PATH \(.*\) is inside the working directory or reached through a link there/);
    // A script outside the project whose interpreter line names the project's environment.
    const elsewhere = fresh("bin");
    tool(elsewhere, "aider", `#!${python}\nimport sys\n`);
    expect(() => aiderHermeticEntry(project, project, elsewhere, true)).toThrow(`the aider command on PATH (${python}) is inside`);
    // The same install outside the working directory starts.
    const other = fresh("other");
    expect(aiderHermeticEntry(other, other, elsewhere, true)[0]).toBe(python);
  });

  test("the litellm helper is not started with an interpreter of the working directory", () => {
    setLitellmResolverForTests(runLitellmHelper);
    const { project, bin, python } = projectWithEnvironment();
    const marker = join(root, "helper-ran");
    // The stand-in interpreter would write the marker if it were started.
    const real = realpathSync(python);
    writeFileSync(real, `#!/bin/sh\necho ran > ${marker}\nexit 0\n`);
    tool(bin, "aider", `#!${python}\nimport sys\n`);
    const answer = resolveLitellm({ script: "aider", environment: { PATH: bin }, cwd: project, aider: { settings_file: "/s.yml", isolated: false } });
    expect(answer).toEqual({ failed: expect.stringContaining("is inside the working directory or reached through a link there") });
    expect(existsSync(marker)).toBe(false);
    // An interpreter another user could rewrite is not started either.
    const elsewhere = fresh("bin");
    const open = tool(elsewhere, "python3", `#!/bin/sh\necho ran > ${marker}\nexit 0\n`);
    chmodSync(open, 0o777);
    tool(elsewhere, "aider", `#!${open}\nimport sys\n`);
    expect(resolveLitellm({ script: "aider", environment: { PATH: elsewhere }, cwd: project, aider: { settings_file: "/s.yml", isolated: false } }))
      .toEqual({ failed: expect.stringContaining("not a trusted executable") });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("security 4c: a component swapped for a link during the walk", () => {
  for (const [name, walk] of [
    ["own-directory", (base: string, hook: (path: string) => void) => ownDirectoryUnder(base, ["a", "b"], "the test directory", hook)],
    ["openhands", (base: string, hook: (path: string) => void) => openhandsDirectoryUnder(base, ["a", "b"], true, hook)],
  ] as const) {
    test(`${name}: nothing is created behind the link, and the path is refused`, () => {
      const base = fresh("walk");
      const outside = fresh("outside");
      let swapped = false;
      const swap = (path: string): void => {
        if (swapped || path !== join(base, "a")) return;
        swapped = true;
        renameSync(path, join(base, "a-moved"));
        symlinkSync(outside, path);
      };
      expect(() => walk(base, swap)).toThrow(/real directory/);
      expect(swapped).toBe(true);
      expect(readdirSync(outside)).toEqual([]);
    });

    test(`${name}: an undisturbed walk returns the path`, () => {
      const base = fresh("walk");
      expect(walk(base, () => {})).toBe(join(base, "a", "b"));
      expect(lstatSync(join(base, "a", "b")).isDirectory()).toBe(true);
    });
  }

  test("openhands: a missing component without create is null, and nothing is made", () => {
    const base = fresh("walk");
    expect(openhandsDirectoryUnder(base, ["none", "below"], false)).toBeNull();
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("correctness 7: the login file is swapped between its check and its link", () => {
  function codexHome(): { source: string; auth: string; blocked: string } {
    const source = join(fresh("codex"), ".codex");
    mkdirSync(source, { mode: 0o700 });
    const auth = join(source, "auth.json");
    writeFileSync(auth, "{}", { mode: 0o600 });
    const blocked = join(fresh("blocked"), "other.json");
    writeFileSync(blocked, "{}", { mode: 0o600 });
    return { source, auth, blocked };
  }
  const homes = (source: string): string[] => (existsSync(join(source, PARENT_DIR_NAME)) ? readdirSync(join(source, PARENT_DIR_NAME)).filter((entry) => entry.startsWith("run-")) : []);
  const REFUSAL = "changed while the hermetic home was being prepared";

  test("a link put at the name: the hard link is refused and the home removed", () => {
    const { source, auth, blocked } = codexHome();
    expect(() => createCodexHermeticHome(source, false, {
      hard: (from, to) => { renameSync(auth, `${auth}.moved`); symlinkSync(blocked, auth); linkSync(from, to); },
      symlink: symlinkSync,
    })).toThrow(REFUSAL);
    expect(homes(source)).toEqual([]);
  });

  test("another file put at the name: the hard link is refused", () => {
    const { source, auth, blocked } = codexHome();
    expect(() => createCodexHermeticHome(source, false, {
      hard: (from, to) => { renameSync(auth, `${auth}.moved`); linkSync(blocked, auth); linkSync(from, to); },
      symlink: symlinkSync,
    })).toThrow(REFUSAL);
    expect(homes(source)).toEqual([]);
  });

  test("the symbolic-link fallback is refused when the name no longer is the checked file", () => {
    const { source, auth, blocked } = codexHome();
    expect(() => createCodexHermeticHome(source, false, {
      hard: () => { throw new Error("EXDEV"); },
      symlink: (from, to) => { renameSync(auth, `${auth}.moved`); symlinkSync(blocked, auth); symlinkSync(from, to); },
    })).toThrow(REFUSAL);
    expect(homes(source)).toEqual([]);
  });

  test("an undisturbed login is linked as before", () => {
    const { source, auth } = codexHome();
    const home = createCodexHermeticHome(source);
    try { expect(lstatSync(join(home.codexHome, "auth.json")).ino).toBe(lstatSync(auth).ino); }
    finally { home.finalize(); }
  });
});
