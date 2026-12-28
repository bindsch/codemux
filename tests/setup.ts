/**
 * The preload replaces inherited ledger and state roots before tests run.
 * Neither an operator's CALL_LOG nor an inherited TEST_LEDGER may redirect
 * test receipts outside this process's fresh temporary directory.
 */
import { beforeEach } from "bun:test";
import { linkAccountKeychain } from "../src/darwin-keychain-home.js";
import { resetRunSecretsForTests } from "../src/run-secrets.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionCanary } from "../src/hermetic-session-canary-driver.js";
import { setLitellmResolverForTests } from "../src/own-route-litellm.js";
import { sweepLeakedFixtures, type TrackedFixture } from "./helpers/fixture-leak.js";

// The secrets registered for redaction (src/run-secrets.ts) belong to one
// codemux process, which serves one launch. The test process runs many
// launches, so each test starts with none: a fixture key one test registered
// would be removed from another test's output.
beforeEach(() => resetRunSecretsForTests());
// Each test also starts with the baseline litellm resolver set below. A test
// file that installed the real helper and did not restore the baseline made
// later files start a process (tests/review27-security.test.ts did, and
// tests/parity-plain.test.ts then failed when it ran after that file).
beforeEach(() => setLitellmResolverForTests(null));

const dir = mkdtempSync(join(tmpdir(), "codemux-test-ledger-"));
// Test files create their fixtures with mkdtemp under the ignored
// scratch/fix directory, which a fresh checkout does not have: a file that
// ran before any other had created it failed with ENOENT (a fresh CI
// checkout, run 42681779732's environment). The preload creates it once.
mkdirSync(join(import.meta.dir, "../scratch/fix"), { recursive: true });
// No test asks an Aider or OpenHands installed on this machine for its endpoints (src/own-route-litellm.ts).
setLitellmResolverForTests(() => null, true);
// Nor may the claude session canary's control copy the operator's mirror.
sessionCanary.credentialSource = () => join(dir, "no-claude-credential.json");
delete process.env.CODEMUX_CALL_LOG;
process.env.CODEMUX_TEST_LEDGER = join(dir, "calls.jsonl");
process.env.HOME = dir;
process.env.USERPROFILE = dir;
// A harness binary a test starts with this HOME (the installed contracts run
// the real ones) must find a default keychain there on macOS: without it, a
// keychain store would show a dialog on the screen (src/darwin-keychain-home.ts).
linkAccountKeychain(dir);
for (const [name, suffix] of Object.entries({ XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share",
  XDG_STATE_HOME: ".local/state", XDG_CACHE_HOME: ".cache" })) process.env[name] = join(dir, suffix);
// Tests must not depend on the priority of the shell that started them:
// internal bounds stay unscaled. The throttle is tested with injected hosts.
process.env.CODEMUX_THROTTLE_FACTOR = "off";
// In-process launch-command tests must not consult the operator's real
// usagemux through the quota gate (an expired host credential would fail
// the suite; a healthy one would pass it only by luck). The seam is a
// random nonce generated here and mirrored on globalThis: the gate
// honors the variable only when the two match (src/quota-gate.ts), so
// the variable alone — exported by an operator, or leaked into a child —
// disables nothing outside a test preload (round 20, minor 15). The CLI
// test helper strips it from spawned children so they run the real gate.
const quotaGateNonce = crypto.randomUUID();
(globalThis as { __codemuxTestNoQuotaGate?: string }).__codemuxTestNoQuotaGate = quotaGateNonce;
process.env.CODEMUX_TEST_NO_QUOTA_GATE = quotaGateNonce;

/**
 * The fixture-leak guard: detached fixture processes that must not outlive
 * the run (two base.test.ts (now the base-*.test.ts split) orphan fixtures
 * leaked onto the host on October
 * 29, parents reparented to pid 1). A test that starts one registers its
 * identity file — `pid\nstart`, written through tests/helpers/fixture-leak.ts
 * — here and unregisters in its finally; at process exit every still
 * registered fixture whose recorded identity is alive is killed by process
 * group and the run is failed loudly, so a crashed cleanup cannot pass
 * silently and a reused pid is never mistaken for the fixture (the start
 * token must match).
 */
const trackedFixtures: TrackedFixture[] = [];

export function trackFixtureProcess(fixture: TrackedFixture): () => void {
  trackedFixtures.push(fixture);
  return () => {
    const at = trackedFixtures.indexOf(fixture);
    if (at !== -1) trackedFixtures.splice(at, 1);
  };
}

process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort; a leftover temp directory is not a failure.
  }
  for (const killed of sweepLeakedFixtures(trackedFixtures)) {
    console.error(`leaked fixture still alive at exit: ${killed.label} (pid ${killed.pid}); killed now`);
    process.exitCode = 1;
  }
});
