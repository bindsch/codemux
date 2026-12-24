/**
 * Review 20, edges 3: the directory a plain session records for the resume
 * guard is the store the harness process itself resolves, for every
 * harness of the turn-driver table. A redirect that changes between two
 * invocations changes the recorded value, so the guard refuses the resume.
 * No harness is started.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { turnAgentHarnessHome } from "../src/session/cli-homes.js";
import { lookupForResume, recordSessionStart } from "../src/session/registry.js";
import * as homes from "../src/session/turn-driver-homes.js";
import { newRecord, probe } from "./helpers/session-registry.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review20-e2-roots-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HOME = join(root, "home");
mkdirSync(HOME, { recursive: true });

const REDIRECTS = [
  "FACTORY_HOME_OVERRIDE", "GOOSE_PATH_ROOT", "GOOSE_DATA_DIR", "XDG_DATA_HOME", "OPENHANDS_PERSISTENCE_DIR",
  "OPENHANDS_CONVERSATIONS_DIR", "CLINE_DIR", "CLINE_DATA_DIR", "CLINE_SESSION_DATA_DIR", "CURSOR_CONFIG_DIR",
  "GEMINI_CLI_HOME", "QWEN_HOME", "QWEN_RUNTIME_DIR", "PI_CODING_AGENT_DIR", "COPILOT_HOME",
];

/** Runs with HOME at the fixture home and exactly the given redirects set. */
function withEnv<T>(values: Record<string, string>, run: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const name of ["HOME", ...REDIRECTS]) { saved.set(name, process.env[name]); delete process.env[name]; }
  process.env.HOME = HOME;
  Object.assign(process.env, values);
  try { return run(); } finally {
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}

type Agent = Parameters<typeof turnAgentHarnessHome>[0];
const store = (agent: Agent, values: Record<string, string>, passEnv: string[]): string =>
  withEnv(values, () => turnAgentHarnessHome(agent, passEnv, join(root, "cwd")));

// One row per redirect the child receives: where the store then is.
const MOVED: Array<[Agent, string, string, string]> = [
  ["droid", "FACTORY_HOME_OVERRIDE", "/r/factory-home", "/r/factory-home/.factory"],
  ["goose", "GOOSE_PATH_ROOT", "/r/goose-root", "/r/goose-root/data"],
  ["openhands", "OPENHANDS_PERSISTENCE_DIR", "/r/oh", "/r/oh/conversations"],
  ["openhands", "OPENHANDS_CONVERSATIONS_DIR", "/r/oh-conversations", "/r/oh-conversations"],
  ["cline", "CLINE_DIR", "/r/cline", "/r/cline"],
  ["cursor", "CURSOR_CONFIG_DIR", "/r/cursor", "/r/cursor"],
  ["gemini", "GEMINI_CLI_HOME", "/r/gemini-home", "/r/gemini-home/.gemini"],
  ["qwen", "QWEN_HOME", "/r/qwen", "/r/qwen"],
  ["qwen", "QWEN_RUNTIME_DIR", "/r/qwen-runtime", "/r/qwen-runtime"],
  ["pi", "PI_CODING_AGENT_DIR", "/r/pi", "/r/pi"],
];

const DEFAULTS: Array<[Agent, string]> = [
  ["cline", ".cline"], ["cursor", ".cursor"], ["droid", ".factory"], ["pi", ".pi/agent"], ["qwen", ".qwen"],
  ["gemini", ".gemini"], ["copilot", ".copilot"], ["goose", ".local/share/goose"], ["openhands", ".openhands/conversations"],
];

describe("the store a plain session records", () => {
  test.each(DEFAULTS)("%s defaults to the store under HOME", (agent, relative) => {
    expect(store(agent, {}, [])).toBe(join(HOME, relative));
  });

  test.each(MOVED)("%s follows a passed-through %s", (agent, name, value, expected) => {
    expect(store(agent, { [name]: value }, [name])).toBe(expected);
    // Not passed through: the child never receives it, so nothing moves.
    expect(store(agent, { [name]: value }, [])).toBe(store(agent, {}, []));
  });

  test("goose follows XDG_DATA_HOME, which every child inherits", () => {
    expect(store("goose", { XDG_DATA_HOME: "/r/xdg" }, [])).toBe("/r/xdg/goose");
    // GOOSE_PATH_ROOT outranks it, and a relative XDG value is ignored.
    expect(store("goose", { XDG_DATA_HOME: "/r/xdg", GOOSE_PATH_ROOT: "/r/root" }, ["GOOSE_PATH_ROOT"])).toBe("/r/root/data");
    expect(store("goose", { XDG_DATA_HOME: "relative" }, [])).toBe(join(HOME, ".local/share/goose"));
  });

  test("openhands's conversations redirect outranks its persistence redirect", () => {
    const both = { OPENHANDS_PERSISTENCE_DIR: "/r/oh", OPENHANDS_CONVERSATIONS_DIR: "/r/conv" };
    expect(store("openhands", both, Object.keys(both))).toBe("/r/conv");
  });

  test("qwen resolves a relative redirect against the session directory", () => {
    expect(store("qwen", { QWEN_RUNTIME_DIR: "runtime" }, ["QWEN_RUNTIME_DIR"])).toBe(join(root, "cwd", "runtime"));
    const both = { QWEN_HOME: "/r/qwen", QWEN_RUNTIME_DIR: "/r/runtime" };
    expect(store("qwen", both, Object.keys(both))).toBe("/r/runtime");
  });

  test("copilot never follows COPILOT_HOME: the sanitizer keeps it from every child", () => {
    expect(store("copilot", { COPILOT_HOME: "/r/copilot" }, ["COPILOT_HOME"])).toBe(join(HOME, ".copilot"));
  });

  test("a redirect that moves a part of the store codemux does not model is refused", () => {
    const resolve = (homes as unknown as { turnAgentSessionStore?: (agent: Agent, passEnv: string[]) => string }).turnAgentSessionStore;
    expect(typeof resolve).toBe("function");
    for (const [agent, name] of [["cline", "CLINE_DATA_DIR"], ["cline", "CLINE_SESSION_DATA_DIR"], ["goose", "GOOSE_DATA_DIR"]] as const) {
      expect(() => withEnv({ [name]: "/r/part" }, () => resolve!(agent, [name]))).toThrow(`${agent} sessions refuse --pass-env ${name}`);
      // Not passed through: nothing reaches the child, nothing is refused.
      expect(withEnv({ [name]: "/r/part" }, () => resolve!(agent, []))).toBe(store(agent, {}, []));
    }
    expect(() => withEnv({ CLINE_DIR: "relative" }, () => resolve!("cline", ["CLINE_DIR"]))).toThrow("must be an absolute path");
  });
});

test.each(MOVED)("the resume guard refuses %s when %s differs from the session's creation", (agent, name, value) => {
  const path = join(root, `registry-${agent}-${name}`, "sessions.json");
  const created = store(agent, { [name]: value }, [name]);
  expect(recordSessionStart(path, newRecord({ agent, harness_home: created, pass_env: [name] })).ok).toBe(true);
  // The same redirect: the same store.
  expect(lookupForResume(path, "sess-1", probe({ agent, harnessHome: store(agent, { [name]: value }, [name]), passEnv: [name] })).outcome).toBe("ok");
  // Another value, or none: another store, so the guard refuses before any other rule can pass it.
  for (const later of [store(agent, { [name]: "/r/elsewhere" }, [name]), store(agent, {}, [])]) {
    const verdict = lookupForResume(path, "sess-1", probe({ agent, harnessHome: later, passEnv: [name] }));
    expect(verdict.outcome).toBe("refused");
    if (verdict.outcome === "refused") expect(verdict.reason).toContain("was created against harness home");
  }
});

describe("the brand root codemux keeps private homes under", () => {
  test("is the adapter's own directory, whatever redirect is passed through", () => {
    for (const [agent, name, value] of MOVED) {
      if (agent === "pi" || agent === "qwen") continue; // their brand root follows the redirect
      expect(withEnv({ [name]: value }, () => homes.turnAgentStateRoot(agent, [name])))
        .toBe(withEnv({}, () => homes.turnAgentStateRoot(agent, [])));
    }
    expect(withEnv({}, () => homes.turnAgentStateRoot("goose", []))).toBe(join(HOME, ".config/goose"));
    expect(withEnv({}, () => homes.turnAgentStateRoot("openhands", []))).toBe(join(HOME, ".openhands"));
  });

  test("pi's is the adapter's resolver: an empty value is no relocation, a relative one is refused", () => {
    expect(withEnv({ PI_CODING_AGENT_DIR: "" }, () => homes.turnAgentStateRoot("pi", ["PI_CODING_AGENT_DIR"]))).toBe(join(HOME, ".pi/agent"));
    expect(() => withEnv({ PI_CODING_AGENT_DIR: "relative" }, () => homes.turnAgentStateRoot("pi", ["PI_CODING_AGENT_DIR"])))
      .toThrow("passed-through PI_CODING_AGENT_DIR must be an absolute path");
    // The adapter refuses the same value with the same text.
    const adapter = getAdapter("pi", { HOME, PI_CODING_AGENT_DIR: "relative" });
    expect(() => adapter.validateRunRequest({ agent: "pi", prompt: "x", passthroughEnv: ["PI_CODING_AGENT_DIR"] }))
      .toThrow("passed-through PI_CODING_AGENT_DIR must be an absolute path");
  });
});
