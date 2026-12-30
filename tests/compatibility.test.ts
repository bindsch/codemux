// Other projects call codemux all day (docs/REQUIREMENTS.md, rule 1). The
// commands, options, and `list --json` fields of the last release are recorded
// in tests/fixtures/cli-surface-2.3.6.json. Removing one needs a major
// version; an addition is added to the file when it is released.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createFakeBinaryEnv, READS_PROMPT, runCli } from "./helpers/cli.js";

const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/cli-surface-2.3.6.json"), "utf8")) as {
  commands: Record<string, string[]>;
  listKeys: [string[], string];
};

describe("what callers of the last release use", () => {
  for (const [command, options] of Object.entries(recorded.commands)) {
    test(`${command} keeps its options`, async () => {
      const { stdout, exitCode } = await runCli([...command.split(" "), "--help"]);
      expect(exitCode).toBe(0);
      expect(options.filter((option) => !new RegExp(`(^|\\s)${option}(\\s|$)`, "m").test(stdout))).toEqual([]);
    });
  }

  test("list --json keeps its fields", async () => {
    const listed = JSON.parse((await runCli(["list", "--json"])).stdout) as { agents: Record<string, unknown>[] };
    expect(Object.keys(listed)).toEqual(expect.arrayContaining(recorded.listKeys[0]));
    for (const agent of listed.agents) expect(Object.keys(agent)).toEqual(expect.arrayContaining(recorded.listKeys[1].split(",")));
  });

  test("a settings file with runSlots works and prints one line; other commands print none", async () => {
    const home = mkdtempSync(join(tmpdir(), "codemux-run-slots-setting-"));
    const fake = createFakeBinaryEnv({
      claude: `if [ "$1" = "--version" ]; then echo '2.1.337 (Claude Code)'; exit 0; fi\n${READS_PROMPT}echo '{"type":"result","subtype":"success","result":"OK."}'`,
    });
    try {
      mkdirSync(join(home, "codemux"));
      const path = join(home, "codemux", "config.yaml");
      // A value the last release refused must not stop a launch either.
      for (const value of ["8", "many"]) {
        writeFileSync(path, `runSlots: ${value}\n`);
        expect(loadConfig(path).ignoredKeys).toEqual(["runSlots"]);
        const run = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", "claude", "-p", "x"], { ...fake.env, XDG_CONFIG_HOME: home });
        expect(run.exitCode, run.stderr).toBe(0);
        expect(run.stderr.split("\n").filter((line) => line.includes("runSlots"))).toEqual([
          "codemux: the runSlots setting is ignored: parallel runs are no longer limited; remove it from config.yaml",
        ]);
      }
      expect((await runCli(["list"], { XDG_CONFIG_HOME: home })).stderr).toBe("");
    } finally {
      fake.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
