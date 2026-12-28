import { describe, test, expect, spyOn } from "bun:test";
import * as adaptersIndex from "../src/adapters/index.js";
import * as fs from "node:fs";
import { AGENT_IDS, getAdapter } from "../src/adapters/index.js";
import { CURSOR_ENTRY_ENV, CursorAdapter } from "../src/adapters/cursor.js";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as os from "node:os";
import { join } from "node:path";
import {
  scratchCwdUnder,
  verificationCwd,
  verifyAgentWiring,
  verifyAgentsWiring,
} from "../src/verify.js";
import { assertNoCopilotProjectExecutionConfig } from "../src/project-safety.js";
import { buildFixtureScodeCommands as buildEffectiveScodeCommands } from "./helpers/verify.js";

describe("Verifier", () => {
  test("verification cwd ends the project-configuration walk at itself", () => {
    // The scratch dir must be a walk root: a harness configuration file in an
    // ancestor (the user's temp root, say) must not reach the adapters.
    const cwd = verificationCwd();
    expect(existsSync(join(cwd, ".git"))).toBe(true);
    expect(() => assertNoCopilotProjectExecutionConfig(cwd)).not.toThrow();

    // Same shape, reproduced in a private tree: planted config one level up
    // is invisible once the child carries the marker, visible without it.
    const root = mkdtempSync(join(tmpdir(), "codemux-verify-root-"));
    try {
      mkdirSync(join(root, ".claude"));
      writeFileSync(join(root, ".claude", "settings.local.json"), "{}");
      const bare = join(root, "bare");
      mkdirSync(bare);
      expect(() => assertNoCopilotProjectExecutionConfig(bare)).toThrow();
      const marked = join(root, "marked");
      mkdirSync(join(marked, ".git"), { recursive: true });
      expect(() => assertNoCopilotProjectExecutionConfig(marked)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifyAgentsWiring returns one result per agent", () => {
    // Building every adapter's real command is spawn-free (see the
    // CursorEntry comment in src/adapters/cursor.ts), so this stays in
    // the default timeout.
    const rows = verifyAgentsWiring(AGENT_IDS);
    expect(rows.length).toBe(AGENT_IDS.length);
  });

  test("verifyAgentsWiring has no FAIL rows for current adapters", () => {
    const rows = verifyAgentsWiring(AGENT_IDS);
    for (const row of rows) {
      expect(row.mappingOk).toBe(true);
      expect(row.runBuildOk).toBe(true);
      expect(row.tuiBuildOk).toBe(true);
      expect(row.status).not.toBe("FAIL");
    }
  });

  test("verifyAgentWiring supports single-agent validation", () => {
    const row = verifyAgentWiring("codex");
    expect(row.agentId).toBe("codex");
    expect(row.mappingOk).toBe(true);
    expect(row.runBuildOk).toBe(true);
    expect(row.tuiBuildOk).toBe(true);
  });

  test("cursor wiring stays PASS without a credential file", () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    const home = mkdtempSync(join(scratch, "cursor-verify-home-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cursor-agent"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const savedPath = process.env.PATH;
    process.env.PATH = bin;
    const homeOf = spyOn(os, "homedir").mockReturnValue(home);
    try {
      expect(existsSync(join(home, ".cursor", "auth.json"))).toBe(false);
      const row = verifyAgentWiring("cursor");
      expect(row.installed).toBe(true);
      expect(row.runBuildOk).toBe(true);
      expect(row.tuiBuildOk).toBe(true);
      expect(row.status).toBe("PASS");
      expect(row.issues).toEqual([]);
    } finally {
      homeOf.mockRestore();
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an exported CODEMUX_CURSOR_ENTRY never fails the static wiring check", () => {
    // Round-5 regression: `codemux verify` in a shell with the desktop
    // opt-in exported built cursor's commands through the launch-path
    // adapter -- the variable selected the desktop entry, the empty
    // passthrough could not authorize it, and the wiring check recorded
    // the refusal as "run command generation failed" and reported FAIL.
    // Verify is static, so its result must not depend on the operator's
    // opt-ins: it builds against a PATH-only environment view
    // (staticWiringEnv in src/verify.ts).
    const saved = process.env[CURSOR_ENTRY_ENV];
    process.env[CURSOR_ENTRY_ENV] = "cursor";
    try {
      // The launch view really does refuse in this exact environment
      // (wherever `cursor` resolves, the default finder's own rule): this
      // pins the premise, so the test bites instead of passing vacuously
      // on machines without the desktop binary.
      if (Bun.which("cursor", { PATH: process.env.PATH }) !== null) {
        const launchView = new CursorAdapter(undefined, process.env);
        expect(() =>
          launchView.validateRunRequest({
            agent: "cursor",
            prompt: "verify",
            cwd: verificationCwd(),
          })
        ).toThrow(/CODEMUX_CURSOR_ENTRY/);
      }
      const row = verifyAgentWiring("cursor");
      expect(row.runBuildOk).toBe(true);
      expect(row.tuiBuildOk).toBe(true);
      expect(row.status).not.toBe("FAIL");
      expect(row.issues).toEqual([]);
    } finally {
      if (saved === undefined) {
        delete process.env[CURSOR_ENTRY_ENV];
      } else {
        process.env[CURSOR_ENTRY_ENV] = saved;
      }
    }
  });

  test("exported provider overrides never change the static wiring result", () => {
    // Round-5 regression: an exported CODEMUX_<AGENT>_PROVIDER_* trio made
    // `codemux verify` FAIL the agents it named — the factories dropped the
    // view for claude/codex/openhands (codex's "headless runs only" TUI
    // refusal fired inside verifyTuiBuilds; claude and openhands failed the
    // same way on a modelless override), and the base unsupported-override
    // check read process.env directly, failing every non-supporting harness
    // (zai pinned here). Verify is static: its rows must be identical
    // whatever the operator exported.
    const clean = verifyAgentsWiring(AGENT_IDS);
    const vars: Record<string, string> = {};
    // Supporting and non-supporting harnesses alike: a non-supporting one
    // (gemini, qwen) must not turn FAIL because the operator exported an
    // override for it — verify keeps only PATH from the shell.
    for (const agent of ["claude", "codex", "openhands", "zai", "gemini", "qwen", "agy"]) {
      vars[`CODEMUX_${agent.toUpperCase()}_PROVIDER_BASE_URL`] = "https://override.example";
      vars[`CODEMUX_${agent.toUpperCase()}_PROVIDER_API_KEY`] = "k";
      vars[`CODEMUX_${agent.toUpperCase()}_PROVIDER_MODEL`] = "m";
    }
    for (const [name, value] of Object.entries(vars)) process.env[name] = value;
    try {
      const withOverrides = verifyAgentsWiring(AGENT_IDS);
      expect(withOverrides.every((row) => row.status !== "FAIL")).toBe(true);
      expect(withOverrides).toEqual(clean);
    } finally {
      for (const name of Object.keys(vars)) delete process.env[name];
    }
  });

  test("buildEffectiveScodeCommands returns run+tui rows for each autonomy level", () => {
    const rows = buildEffectiveScodeCommands(["codex"]);
    expect(rows.length).toBe(8);
    expect(new Set(rows.map(
      (row) => `${row.agentId}:${row.autonomy}:${row.mode}`
    ))).toEqual(new Set([
      "codex:read-only:run",
      "codex:read-only:tui",
      "codex:low:run",
      "codex:low:tui",
      "codex:medium:run",
      "codex:medium:tui",
      "codex:high:run",
      "codex:high:tui",
    ]));
    expect(rows.every((row) => row.command[0] === "scode")).toBe(true);
  });

  test("every previewed scode argv pins the verification workdir like a real launch (round 372, item 15)", () => {
    // The real spawns (cli-runtime.ts) pass the run's workdir, which emits
    // `-C <cwd>` — the pin that makes scode's cwd-dependent project
    // detection see the same tree the run sees. The preview passed
    // undefined, so the listed argv carried no pin while the launched one
    // did: the preview showed a command shape the launch never runs.
    const rows = buildEffectiveScodeCommands(["codex"]);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const pin = row.command.indexOf("-C");
      expect(pin).toBeGreaterThan(-1);
      expect(row.command[pin + 1]).toBe(verificationCwd());
    }
  });

  test("buildEffectiveScodeCommands applies override options", () => {
    const rows = buildEffectiveScodeCommands(["codex"], {
      trust: "trusted",
      noNet: true,
      scrubEnv: true,
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.command).toContain("--trust");
      expect(row.command).toContain("trusted");
      expect(row.command).toContain("--no-net");
      expect(row.command).toContain("--scrub-env");
    }
  });

  test("untrusted previews remain read-only at every autonomy level", () => {
    const rows = buildEffectiveScodeCommands(["codex"], { trust: "untrusted" });
    for (const row of rows) {
      expect(row.command).toContain("--ro");
      expect(row.command).not.toContain("--rw");
    }
  });

  test("buildEffectiveScodeCommands keeps API access while enforcing filesystem modes", () => {
    const rows = buildEffectiveScodeCommands(["codex", "opencode"]);
    const codexLowRun = rows.find(
      (row) => row.agentId === "codex" && row.autonomy === "low" && row.mode === "run"
    );
    const opencodeMediumRun = rows.find(
      (row) => row.agentId === "opencode" && row.autonomy === "medium" && row.mode === "run"
    );

    expect(codexLowRun).toBeDefined();
    expect(codexLowRun?.command).toContain("--trust");
    expect(codexLowRun?.command).toContain("standard");

    expect(opencodeMediumRun).toBeDefined();
    expect(opencodeMediumRun?.command).toContain("--trust");
    expect(opencodeMediumRun?.command).toContain("standard");
  });

  test("an effort-capable adapter without a low level is previewed with no effort (review round 361)", () => {
    // The scode listing picked effort "low" gated only on supportsEffort,
    // without the effortLevels membership guard its sibling applies; the
    // first effort-capable adapter lacking a low level would have "low"
    // forced into its TUI command. No real adapter omits low today, so the
    // registry is pointed at one that does.
    const efforts: (string | undefined)[] = [];
    const fake = {
      providerOverride: () => null,
      supportsTuiEffort: () => true,
      capabilities: () => ({
        supportsEffort: true,
        effortLevels: ["medium", "high"],
      }),
      buildRunCommand: () => ["cursor-agent"],
      buildTuiCommand: (_model: unknown, _autonomy: unknown, effort?: string) => {
        efforts.push(effort);
        return ["cursor-agent"];
      },
    } as unknown as ReturnType<typeof getAdapter>;
    const registry = spyOn(adaptersIndex, "getAdapter").mockReturnValue(fake);
    try {
      const rows = buildEffectiveScodeCommands(["cursor"]);
      expect(rows).toHaveLength(8);
      expect(efforts).toHaveLength(4);
      expect(efforts.every((effort) => effort === undefined)).toBe(true);
    } finally {
      registry.mockRestore();
    }
  });
});

describe("the scratch cwd refuses a name swapped mid-setup (round 401, item 10)", () => {
  test("a fixed path swapped for a symlink between the trusted check and the marker is not reused", () => {
    // The old code lstat'd the fixed path, then created the `.git` marker
    // and handed the path to the run — a same-uid writer with access to
    // the root could swap the name for a symlink inside that window and
    // receive the marker (or the run's cwd) through it. The revalidation
    // refuses the reused name and falls back to a fresh mkdtemp.
    const root = mkdtempSync(join(tmpdir(), "codemux-verify-swap-"));
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const fixed = join(root, `codemux-verify-${uid ?? "u"}`);
    const evil = join(root, "evil");
    try {
      mkdirSync(evil, { mode: 0o700 });
      // The first evaluation creates the fixed path and its marker.
      expect(scratchCwdUnder(root)).toBe(fixed);
      const realLstat = fs.lstatSync;
      const realRename = fs.renameSync;
      let statCalls = 0;
      const lstat = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
        if (String(path) === fixed) {
          statCalls += 1;
          // The third look at the fixed path (the revalidation, after the
          // existed and trusted checks) finds the name swapped: the
          // attacker took the directory and left a symlink behind.
          if (statCalls === 3) {
            realRename(fixed, join(root, "stolen"));
            fs.symlinkSync(evil, fixed, "dir");
          }
        }
        return realLstat(path, options);
      }) as typeof fs.lstatSync);
      try {
        const dir = scratchCwdUnder(root);
        expect(dir).not.toBe(fixed);
        // The fallback is a fresh private scratch with its own marker.
        expect(existsSync(join(dir, ".git"))).toBe(true);
        // Nothing was created through the swapped link.
        expect(fs.readdirSync(evil)).toEqual([]);
      } finally {
        lstat.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
