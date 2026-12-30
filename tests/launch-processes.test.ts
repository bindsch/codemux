// The programs codemux starts before the agent, pinned (docs/REQUIREMENTS.md,
// "What the release gate proves"). On 2026-12-29 a sandboxed launch started
// twelve of them, and each took seconds on a loaded Mac. A new one here
// needs a security or correctness reason, stated beside its call.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { HARNESS_CONTRACTS } from "../src/harness-contracts.js";
import { AGENT_IDS } from "../src/types.js";
import { launchFixture, runArguments } from "./helpers/launch-fixture.js";

const ROOT = join(import.meta.dir, "..");

for (const agent of AGENT_IDS) {
  for (const sandboxed of [true, false]) {
    test(`${agent}, ${sandboxed ? "sandboxed" : "direct"}: one version probe at most, then the agent`, () => {
      const fixture = launchFixture(agent);
      const spawns = join(fixture.cwd, "..", "spawns");
      try {
        const run = Bun.spawnSync([process.execPath, "--preload", join(ROOT, "tests/helpers/count-spawns.ts"), join(ROOT, "src/index.ts"),
          ...runArguments(agent, sandboxed)], { cwd: fixture.cwd, env: { ...fixture.env, LAUNCH_SPAWNS: spawns }, timeout: 30_000 });
        const name = getAdapter(agent).binaryName;
        const started = existsSync(spawns) ? readFileSync(spawns, "utf8").trimEnd().split("\n").map((line) => basename(line.split(" ")[0]!)) : [];
        // Why each is needed: a harness version can be known to break the
        // autonomy that was asked for, and only the harness knows it.
        const probe = HARNESS_CONTRACTS[agent] === undefined ? [] : [name];
        const launch = sandboxed ? "scode" : name;
        // The usage read, when it came to it, started after the agent.
        expect(started.slice(probe.length + 1).filter((program) => program !== "usagemux")).toEqual([]);
        expect(started.slice(0, probe.length + 1), run.stderr.toString()).toEqual([...probe, launch]);
        expect(fixture.ran()).toContain("agent");
      } finally { fixture.cleanup(); }
    }, 40_000);
  }
}
