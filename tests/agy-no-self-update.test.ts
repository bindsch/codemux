// Several agy runs at once each started agy's own updater, and one of them
// left a damaged program (Linux, 2026-12-30).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

test.each([
  ["without a sandbox", ["--no-sandbox", "--auto", "high"]],
  ["in a sandbox that removes credentials", ["--sandbox", "--sandbox-scrub-env", "--auto", "medium"]],
])("agy cannot update itself during a run %s", async (_name, flags) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-no-update-")));
  const seen = join(root, "seen"), kept = join(root, "kept"), work = join(root, "home/work");
  mkdirSync(work, { recursive: true });
  const fake = createFakeBinaryEnv({
    agy: `if [ "$1" = "--version" ]; then echo 1.6.6; exit 0; fi
cat >/dev/null; printf '%s' "$AGY_CLI_DISABLE_AUTO_UPDATE" > '${seen}'`,
    scode: `if [ "$1" = "--help" ]; then echo '  --keep-env NAMES'; exit 0; fi
printf '%s\\n' "$@" > '${kept}'; while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`,
  });
  try {
    await runCli(["run", "-a", "agy", "--cwd", work, "-p", "hello", ...flags], { ...fake.env, HOME: join(root, "home"), AGY_CLI_DISABLE_AUTO_UPDATE: "false" });
    expect(readFileSync(seen, "utf8")).toBe("true");
    if (flags.includes("--sandbox-scrub-env")) expect(readFileSync(kept, "utf8")).toContain("AGY_CLI_DISABLE_AUTO_UPDATE");
  } finally { fake.cleanup(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("sessions and the tui build their environment from the same place", () => {
  const adapter = new AgyAdapter({ HOME: "/nonexistent", PATH: "/usr/bin" });
  expect(adapter.buildExecutionEnv().AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
});
