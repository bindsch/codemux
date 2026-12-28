import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as accountHomeModule from "../src/account-home.js";
import type { BaseAdapter } from "../src/adapters/base.js";
import { assertHarnessSupported } from "../src/cli-runtime.js";
import { launchInRunSlot, runSlotDirectory, watchBinaries } from "../src/run-slots.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { createRunFakeBinaryEnv as createFakeBinaryEnv } from "./helpers/cli.js";

const ok: RunResult = { stdout: "", stderr: "", exitCode: 0, success: true };
const AUDITED = "#!/bin/sh\ncase \"$1\" in --version) printf '1.18.11\\n';; *) printf 'ran\\n';; esac\n";

describe("binaries watched across a slot wait (review round 13)", () => {
  test("a redirect symlink retargeted during the wait reads as changed", async () => {
    // Regression: the PATH launcher and the redirect's resolved target were
    // watched, not OPENCODE_BIN_PATH itself, so pointing the link at another
    // binary while the old one stayed in place went unnoticed.
    const fake = createFakeBinaryEnv({ opencode: 'exec "$OPENCODE_BIN_PATH" "$@"' });
    const root = mkdtempSync(join(tmpdir(), "codemux-watch-redirect-"));
    const cwd = mkdtempSync(join(tmpdir(), "codemux-watch-work-"));
    try {
      const first = join(root, "opencode-a");
      const second = join(root, "opencode-b");
      for (const path of [first, second]) {
        writeFileSync(path, AUDITED);
        chmodSync(path, 0o755);
      }
      writeFileSync(second, `${AUDITED}# a different build\n`);
      const link = join(root, "opencode-link");
      symlinkSync(first, link);
      const checked: string[] = [];
      const env = { PATH: fake.env.PATH ?? "", OPENCODE_BIN_PATH: link };
      await assertHarnessSupported("opencode", "opencode", cwd, env, "low", false, ["OPENCODE_BIN_PATH"], undefined, checked);
      expect(checked).toContain(link);
      const changed = watchBinaries(checked);
      expect(changed()).toBe(false);
      unlinkSync(link);
      symlinkSync(second, link);
      expect(changed()).toBe(true);
    } finally {
      fake.cleanup();
      rmSync(root, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("with nothing recorded, a harness found on PATH after the wait reads as changed", () => {
    // Regression: a harness missing at the check left the list empty, and
    // one installed during the wait launched without a version verdict.
    expect(watchBinaries([], () => null)()).toBe(false);
    expect(watchBinaries([], () => "/opt/new/opencode")()).toBe(true);
  });
});

describe("the slot pool's directory (review round 13)", () => {
  test("processes started with different HOME values share one pool", () => {
    // Regression: Bun's os.userInfo().homedir is the startup HOME, so each
    // private home had its own pool and its own N slots.
    const script = `import { runSlotDirectory } from ${JSON.stringify(join(import.meta.dir, "../src/run-slots.ts"))}; console.log(runSlotDirectory());`;
    const seen = ["/tmp/codemux-home-a", "/tmp/codemux-home-b"].map((home) => {
      const child = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, HOME: home, XDG_STATE_HOME: `${home}/state`, XDG_RUNTIME_DIR: `${home}/run` }, stdout: "pipe", stderr: "pipe" });
      expect(child.exitCode).toBe(0);
      return child.stdout.toString().trim();
    });
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).toBe(runSlotDirectory());
    expect(seen[0]).not.toContain("codemux-home-");
  });

  test("a named directory whose mode is not 0700 is refused, never changed", async () => {
    // Regression: CODEMUX_RUN_SLOT_DIR=$HOME turned the home directory's
    // 0755 into 0700 on the first capped run.
    const root = mkdtempSync(join(tmpdir(), "codemux-named-pool-"));
    const named = join(root, "shared");
    mkdirSync(named);
    chmodSync(named, 0o755);
    try {
      const warnings: string[] = [];
      let launched = 0;
      await launchInRunSlot(2, {} as BaseAdapter, { agent: "claude" } as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 5_000 },
        { environment: { CODEMUX_RUN_SLOT_DIR: named }, warn: (line) => warnings.push(line), launch: async () => { launched += 1; return ok; } });
      expect(launched).toBe(1);
      expect(statSync(named).mode & 0o777).toBe(0o755);
      expect(warnings.join("")).toContain("not 0700");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an uncapped run never looks up the default directory", async () => {
    // Regression: the directory was resolved before the uncapped branch, so
    // a failed user-database lookup refused runs that had no cap at all.
    const lookup = spyOn(accountHomeModule, "accountHome").mockImplementation(() => { throw new Error("no passwd entry"); });
    const userInfo = spyOn(os, "userInfo").mockImplementation(() => { throw new Error("no passwd entry"); });
    try {
      let launched = 0;
      await launchInRunSlot(undefined, {} as BaseAdapter, { agent: "claude" } as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 5_000 },
        { environment: {}, launch: async () => { launched += 1; return ok; } });
      expect(launched).toBe(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(userInfo).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      userInfo.mockRestore();
    }
  });
});
