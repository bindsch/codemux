import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAllAdapters } from "../src/adapters/index.js";
import { OPENHANDS_AGENT_SETTINGS } from "../src/openhands-agent-settings.js";
import { assertOwnDirectory, ownDirectoryUnder } from "../src/openhands-private-dirs.js";
import { assertNoOpenhandsProjectSkills, openhandsPublicSkillsCache, plantOpenhandsNoPublicSkills } from "../src/openhands-skills.js";
import { OPENHANDS_DRIVER_PROFILE } from "../src/session/openhands-driver.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";

// Review round 3 of the OpenHands parity work (2026-12-09): one regression
// test per finding.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function scratch(): string {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-review3-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

/** A session home after one prepared tools-none turn. */
function sessionHome() {
  const base = scratch();
  const home = join(base, "home"), outside = join(base, "outside");
  mkdirSync(home); mkdirSync(outside);
  prepareOpenhandsSessionTurn({ home, tools: "none", model: "m" });
  return { base, home, outside };
}

describe("finding 1: a turn never writes or unlinks through a linked directory of the private home", () => {
  test("a linked persistence directory refuses every later turn and the target is untouched", () => {
    const { home, outside } = sessionHome();
    // What a turn child could do: move .openhands away and link another
    // directory of the same user in its place.
    renameSync(join(home, ".openhands"), join(home, "moved"));
    writeFileSync(join(outside, OPENHANDS_AGENT_SETTINGS), "the operator's own file");
    writeFileSync(join(outside, "mcp.json"), "the operator's own servers");
    symlinkSync(outside, join(home, ".openhands"));
    for (const tools of ["none", "default"] as const) {
      expect(() => prepareOpenhandsSessionTurn({ home, tools, model: "m" })).toThrow("something other than a real directory");
    }
    expect(readFileSync(join(outside, OPENHANDS_AGENT_SETTINGS), "utf8")).toBe("the operator's own file");
    expect(readFileSync(join(outside, "mcp.json"), "utf8")).toBe("the operator's own servers");
    expect(existsSync(join(outside, "cache"))).toBe(false);
  });

  test.each(["cache", "cache/skills", "cache/skills/public-skills"])("a linked %s below it refuses too", (part) => {
    const { home, outside } = sessionHome();
    const target = join(home, ".openhands", part);
    renameSync(target, join(home, "moved"));
    symlinkSync(outside, target);
    expect(() => prepareOpenhandsSessionTurn({ home, tools: "none", model: "m" })).toThrow();
    expect(existsSync(join(outside, ".git"))).toBe(false);
    expect(existsSync(join(outside, "skills"))).toBe(false);
  });

  test("a linked home, a file in a directory's place, and a directory of another user refuse", () => {
    const { base, home, outside } = sessionHome();
    symlinkSync(home, join(base, "home-link"));
    expect(() => ownDirectoryUnder(join(base, "home-link"), [".openhands"])).toThrow("something other than a real directory");
    writeFileSync(join(outside, "file"), "x");
    expect(() => assertOwnDirectory(join(outside, "file"))).toThrow("something other than a real directory");
    expect(() => assertOwnDirectory(join(outside, "absent"))).toThrow("something other than a real directory");
    const uid = spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      expect(() => assertOwnDirectory(home)).toThrow("belongs to another user");
      expect(() => prepareOpenhandsSessionTurn({ home, tools: "none", model: "m" })).toThrow("belongs to another user");
    } finally { uid.mockRestore(); }
    // An untouched home still prepares, and a missing directory is not created by a removal.
    expect(() => prepareOpenhandsSessionTurn({ home, tools: "default", model: "m" })).not.toThrow();
    expect(ownDirectoryUnder(outside, ["none", "below"], false)).toBeNull();
    expect(existsSync(join(outside, "none"))).toBe(false);
  });
});

describe("finding 2: a tools-none session turn that shows an action fails", () => {
  const id = "0123456789ab4cde8f0123456789abcd";
  const message = JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
  const action = JSON.stringify({ kind: "ActionEvent", source: "agent", tool_name: "invoke_skill", action: { kind: "InvokeSkillAction" } });
  const stdout = (lines: string[]) => [...lines, `Conversation ID: ${id}`].join("\n");
  const parse = OPENHANDS_DRIVER_PROFILE.parseTurnOutput!;

  test("the verdict fails and names the action", () => {
    const verdict = parse(stdout([action, message]), null, { tools: "none" });
    expect(verdict.failed).toBe(true);
    expect(verdict.failureReason).toBe("openhands ran the action invoke_skill in a --tools none turn");
  });

  test("the same stream with the default tools, and a message-only tools-none stream, do not fail", () => {
    expect(parse(stdout([action, message]), null, { tools: "default" }).failed).toBe(false);
    expect(parse(stdout([action, message]), null).failed).toBe(false);
    expect(parse(stdout([message]), null, { tools: "none" }).failed).toBe(false);
  });
});

describe("finding 3: a directory that cannot be listed refuses a hermetic launch", () => {
  const tree = () => {
    const base = scratch();
    const root = join(base, "repo"), middle = join(root, "pkg"), work = join(middle, "sub");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(root, ".git"));
    // Searchable but not listable: a file in it opens by name.
    const lock = () => { chmodSync(middle, 0o311); cleanup.push(() => chmodSync(middle, 0o755)); };
    return { middle, work, lock };
  };
  const root = process.getuid?.() === 0;

  test.skipIf(root)("a known name in it is reported by path", () => {
    const { middle, work, lock } = tree();
    mkdirSync(join(middle, ".openhands"));
    lock();
    expect(() => assertNoOpenhandsProjectSkills(work)).toThrow(`offending path: ${join(middle, ".openhands")}`);
  });

  test.skipIf(root)("an unusual letter case in it, or nothing at all, still refuses", () => {
    for (const plant of [true, false]) {
      const { middle, work, lock } = tree();
      if (plant) writeFileSync(join(middle, "aGeNtS.Md"), "operator text");
      lock();
      // A file system that ignores letter case finds the file by a usual
      // spelling and names it; a case-sensitive one refuses for the listing.
      const outcome = (() => { try { assertNoOpenhandsProjectSkills(work); return "passed"; } catch (error) { return (error as Error).message; } })();
      if (plant) expect(outcome).toMatch(/cannot list|offending path: .*pkg\/agents\.md$/i);
      else expect(outcome).toContain(`openhands --hermetic cannot list ${middle}`);
    }
  });
});

describe("finding 4: the planted skill cache is verified by content on every turn", () => {
  test.each([
    ["a .git file that names a real repository", (repo: string) => writeFileSync(join(repo, ".git"), "gitdir: /somewhere/real/.git\n")],
    ["a .git file of the same length with other content", (repo: string) => writeFileSync(join(repo, ".git"), "gitdir: ./codemux-no-public-skillz\n")],
    ["a .git link to a file with the planted content", (repo: string) => {
      const copy = join(repo, "..", "copy");
      writeFileSync(copy, readFileSync(join(repo, ".git")));
      rmSync(join(repo, ".git"));
      symlinkSync(copy, join(repo, ".git"));
    }],
    ["a skills directory beside the planted file", (repo: string) => mkdirSync(join(repo, "skills"))],
  ])("%s refuses the next turn", (_label, change) => {
    const { home } = sessionHome();
    change(openhandsPublicSkillsCache(home));
    expect(() => plantOpenhandsNoPublicSkills(home)).toThrow("is not the planted one");
    expect(() => prepareOpenhandsSessionTurn({ home, tools: "default", model: "m" })).toThrow("is not the planted one");
  });

  test("an unchanged cache passes turn after turn", () => {
    const { home } = sessionHome();
    for (let turn = 0; turn < 3; turn++) expect(() => prepareOpenhandsSessionTurn({ home, tools: "none", model: "m" })).not.toThrow();
  });
});

// Review round 9, O5: OpenHands removes its tools on a plain run too, so no
// document names it as a hermetic-only harness any more.
describe("finding 5: the documents describe the OpenHands tools-none carrier", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

  test("the isolation table describes the tool removal instead of a refusal", () => {
    const row = read("docs/isolation.md").split("\n").find((line) => line.startsWith("| OpenHands | Private HOME"))!;
    expect(row).not.toMatch(/\| Refused\. \|$/);
    expect(row).toContain("agent_settings.json");
    expect(row).toContain("Plain runs, hermetic runs, and hermetic sessions");
    expect(row).not.toContain("A plain run refuses.");
    expect(row).toContain("A session without `--hermetic` refuses.");
  });

  test("the release gate text and the probe comments name no hermetic-only harness for probe E", () => {
    const gate = read("docs/RELEASE-GATE.md");
    expect(gate).toContain("only for a harness whose listing declares `toolsNoneRequiresHermetic`. No adapter declares it today");
    expect(gate).not.toMatch(/only where the adapter requires it \((OpenHands|OpenCode)\)/);
    expect(read("docs/cli.md")).not.toContain("OpenHands: `--tools none` on hermetic runs only");
    expect(read("scripts/live-gate/probes.ts")).toContain("which no adapter declares today");
    expect(read("scripts/live-gate/run.ts")).not.toMatch(/\((openhands|opencode), toolsNoneRequiresHermetic\)/);
    expect(read("tests/live-gate-probes.test.ts")).not.toContain("now OpenHands alone");
    // The claim the documents make: no adapter declares the capability.
    for (const agent of getAllAdapters()) expect(agent.capabilities().toolsNoneRequiresHermetic === true, agent.id).toBe(false);
  });
});
