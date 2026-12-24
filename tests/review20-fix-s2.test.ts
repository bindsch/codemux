/** Review 20, lane S2, finding 1 (strict OpenCode). Fixture trees and synthetic values only: no harness
 * and no model starts. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpencodeAdapter } from "../src/adapters/opencode.js";
import { OPENCODE_STRICT_DIR, opencodeStrictRuntimeApplies, opencodeStrictRuntimeEnv } from "../src/opencode-strict-runtime.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { StrictSandboxRefusalError } from "../src/sandbox-command.js";
import { strictRuntimeGrants } from "../src/sandbox-runtime-grants.js";
import { buildOpenCodeTurnCommand } from "../src/session/opencode-command.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review20-s2-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };
const values = (argv: string[], flag: string) => argv.slice(0, argv.indexOf("--"))
  .flatMap((value, index) => value === flag ? [argv[index + 1]!] : []);

describe("finding 1: a strict OpenCode run never writes the operator's cache or state", () => {
  const home = dir(join(root, "home")), cwd = dir(join(root, "project"));
  writeFileSync(join(cwd, "package.json"), "{}\n");
  const data = dir(join(home, ".local/share/opencode")), state = dir(join(home, ".local/state/opencode"));
  dir(join(home, ".cache/opencode/packages"));
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const strictDir = join(data, OPENCODE_STRICT_DIR);

  test("the plain strict command grants neither the real cache nor the real state", () => {
    const argv = buildScodeCommand(["/opt/bin/opencode", "run"], cwd, "low", { agentId: "opencode", strict: true }, "scode", env, true);
    expect(values(argv, "--allow")).toEqual([]);
    for (const relocated of [{ XDG_CACHE_HOME: join(root, "xdg-cache"), XDG_STATE_HOME: join(root, "xdg-state") }]) {
      expect(strictRuntimeGrants("opencode", ["/opt/bin/opencode"], { ...env, ...relocated }, undefined, undefined, true)).toEqual([]);
    }
  });

  test("a missing ~/.opencode in the operator's home is never granted writable", () => {
    expect(existsSync(join(home, ".opencode"))).toBe(false);
    const argv = buildScodeCommand(["/opt/bin/opencode", "run"], cwd, "low", { agentId: "opencode", strict: true }, "scode", env, true);
    expect([...values(argv, "--allow"), ...values(argv, "--allow-ro")]).not.toContain(join(home, ".opencode"));
  });

  test("the adapter's strict run names the strict directories, and they are the only writable grants", () => {
    const adapter = new OpencodeAdapter(env, home);
    const request = { agent: "opencode" as const, prompt: "unused", sandboxed: true, cwd };
    writeFileSync(join(state, "model.json"), '{"recent":[]}', { mode: 0o600 });
    const context = adapter.prepareRun(request, "standard", { strict: true });
    const command = adapter.buildRunCommand(request, context);
    expect(command.slice(0, 3)).toEqual(["env", `XDG_CACHE_HOME=${join(strictDir, ".cache")}`, `XDG_STATE_HOME=${join(strictDir, ".local/state")}`]);
    // Created for the launch, private, with the operator's model preference.
    expect(lstatSync(join(strictDir, ".cache/opencode")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(strictDir, ".local/state/opencode/model.json"), "utf8")).toBe('{"recent":[]}');
    const argv = buildScodeCommand(["/usr/bin/env", ...command.slice(1, 3), "/opt/bin/opencode", "run"], cwd, "low",
      { agentId: "opencode", strict: true }, "scode", env, true);
    expect(values(argv, "--allow")).toEqual([join(strictDir, ".local/state/opencode"), join(strictDir, ".cache/opencode")]);
    // A later launch replaces the copy with the operator's current file, and drops it when there is none.
    writeFileSync(join(state, "model.json"), '{"recent":[1]}', { mode: 0o600 });
    adapter.prepareRun(request, "trusted", { strict: true });
    expect(readFileSync(join(strictDir, ".local/state/opencode/model.json"), "utf8")).toBe('{"recent":[1]}');
    rmSync(join(state, "model.json"));
    adapter.prepareRun(request, "standard", { strict: true });
    expect(existsSync(join(strictDir, ".local/state/opencode/model.json"))).toBe(false);
  });

  test("hermetic, untrusted, and unsandboxed runs take no strict directory; a preview creates nothing", () => {
    expect(opencodeStrictRuntimeApplies({ strict: true })).toBe(true);
    expect(opencodeStrictRuntimeApplies({ strict: true, trust: "untrusted" })).toBe(false);
    expect(opencodeStrictRuntimeApplies({ strict: true }, "untrusted")).toBe(false);
    expect(opencodeStrictRuntimeApplies({})).toBe(false);
    expect(opencodeStrictRuntimeApplies(undefined)).toBe(false);
    const fresh = dir(join(root, "preview-home"));
    const adapter = new OpencodeAdapter({ HOME: fresh, PATH: "/usr/bin:/bin" }, fresh);
    const request = { agent: "opencode" as const, prompt: "unused", sandboxed: true, cwd };
    const context = adapter.prepareRun(request, "standard", { strict: true }, { printOnly: true });
    expect(adapter.buildRunCommand(request, context)).toContain(`XDG_CACHE_HOME=${join(fresh, ".local/share/opencode", OPENCODE_STRICT_DIR, ".cache")}`);
    expect(existsSync(join(fresh, ".local"))).toBe(false);
    expect(adapter.buildRunCommand(request, adapter.prepareRun(request, "standard", {}, { printOnly: true })).join(" ")).not.toContain(OPENCODE_STRICT_DIR);
  });

  test("a strict session turn on the operator's home takes the same directories; a private home keeps its own", () => {
    const saved = { HOME: process.env.HOME, data: process.env.XDG_DATA_HOME, state: process.env.XDG_STATE_HOME };
    process.env.HOME = home; delete process.env.XDG_DATA_HOME; delete process.env.XDG_STATE_HOME;
    try {
      const turn = buildOpenCodeTurnCommand({ autonomy: "low", strictRuntime: true, preview: true, sandboxed: true, cwd });
      expect(turn.slice(0, 3)).toEqual(["env", `XDG_CACHE_HOME=${join(strictDir, ".cache")}`, `XDG_STATE_HOME=${join(strictDir, ".local/state")}`]);
      expect(buildOpenCodeTurnCommand({ autonomy: "low", sandboxed: true, cwd }).join(" ")).not.toContain(OPENCODE_STRICT_DIR);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.data !== undefined) process.env.XDG_DATA_HOME = saved.data;
      if (saved.state !== undefined) process.env.XDG_STATE_HOME = saved.state;
    }
  });

  test("a strict directory replaced by a link refuses the launch, and a link back to the real cache is never granted", () => {
    const linkedHome = dir(join(root, "linked-home"));
    const linkedData = dir(join(linkedHome, ".local/share/opencode")), realCache = dir(join(linkedHome, ".cache"));
    // An earlier sandboxed run could write the data directory: it plants a link.
    dir(join(linkedData, OPENCODE_STRICT_DIR));
    symlinkSync(realCache, join(linkedData, OPENCODE_STRICT_DIR, ".cache"));
    let refusal: unknown;
    try { opencodeStrictRuntimeEnv(linkedData, join(linkedHome, ".local/state/opencode")); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(StrictSandboxRefusalError);
    expect(String(refusal)).toContain("is not a real directory");
    expect(readdirSync(realCache)).toEqual([]);
    // The grant rule holds without the launch check: the link resolves to the operator's cache.
    const assignments = opencodeStrictRuntimeEnv(linkedData, join(linkedHome, ".local/state/opencode"), true);
    expect(strictRuntimeGrants("opencode", ["/usr/bin/env", ...assignments, "/opt/bin/opencode"], { HOME: linkedHome }, undefined, undefined, true))
      .toEqual([join(linkedData, OPENCODE_STRICT_DIR, ".local/state/opencode")]);
  });
});
