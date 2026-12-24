import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { KimiAdapter } from "./adapters/kimi.js";
import { kimiHermeticConfig, MAX_KIMI_STATE_BYTES } from "./kimi-hermetic.js";
import { createCanaryScratch, mintCanaryMarker, trackScratchRemoval, untrackScratchRemoval } from "./hermetic-canary.js";
import { prepareRunDirParent } from "./hermetic-home.js";
import { readFileBytesBounded } from "./file-io.js";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { linkKimiOauthDirectory } from "./kimi-oauth-link.js";
import { registerKimiPrivateHome } from "./kimi-auth-state.js";
import { scodeAccountHome } from "./account-home.js";
import { UsageRefusalError } from "./validation.js";

/**
 * Where the session check's stand-in operator home goes, or undefined for
 * the default place under the real brand home.
 *
 * The session check runs its sessions with HOME set to the stand-in. On
 * macOS the real brand home lies in the account home, and scode 0.6.6 and
 * newer block the whole account home when HOME names another directory. A
 * stand-in under the real brand home was then blocked with everything in it:
 * the hermetic session's private home sat inside it, and Kimi's first write
 * failed (`EPERM: operation not permitted, mkdir '<private home>/.kimi-code'`,
 * live gate of 2026-12-24). A grant does not repair it: scode 0.7.2 writes no
 * ancestor metadata rules for a read-write `--allow` under a blocked parent,
 * so Kimi's `fs.watch` of its home still fails. The temp root is outside the
 * account home, so a stand-in there keeps working.
 *
 * Linux keeps the default: scode mounts a fresh `/tmp` there, which would
 * hide a home created under the temp root (src/hermetic-home.ts).
 */
export function kimiSessionCanaryParent(
  platform: NodeJS.Platform = process.platform,
  temp: string = tmpdir(),
  account: string | null = scodeAccountHome()
): string | undefined {
  if (platform !== "darwin") return undefined;
  // A temp directory inside the account home (TMPDIR=~/tmp) would put the
  // stand-in back under the blocked directory, and the check would fail
  // with the EPERM this placement exists to avoid.
  let resolved = temp;
  try { resolved = realpathSync(temp); } catch { /* judged as written */ }
  if (account !== null && (resolved === account || resolved.startsWith(`${account}/`))) {
    throw new UsageRefusalError(
      `kimi: the session check needs a temporary directory outside the account home, and TMPDIR resolves to ${resolved}; ` +
        "run the check with TMPDIR unset or set outside the home"
    );
  }
  return temp;
}

/** Plant home instructions because Kimi hermetic runs refuse project instructions.
 * `scratchParent` moves the planted tree out of the real brand home (kimiSessionCanaryParent). */
export function plantKimiCanary(environment: NodeJS.ProcessEnv = process.env, scratchParent?: string) {
  const source = join(environment.HOME || homedir(), ".kimi-code");
  const root = scratchParent === undefined
    ? mkdtempSync(join(prepareRunDirParent(source, ".codemux-canary"), runDirectoryPrefix()))
    : createCanaryScratch(join(scratchParent, "codemux-kimi-session-canary-"));
  // createCanaryScratch tracks its own root; tracking it twice would leave
  // one exit listener behind.
  if (scratchParent === undefined) trackScratchRemoval(root);
  let forget: (() => void) | undefined;
  const cleanup = () => {
    forget?.();
    rmSync(root, { recursive: true, force: true });
    untrackScratchRemoval(root);
  };
  try {
    const cwd = join(root, "work");
    const operatorHome = join(root, "operator");
    const brandHome = join(operatorHome, ".kimi-code");
    mkdirSync(join(cwd, ".git"), { recursive: true, mode: 0o700 });
    mkdirSync(brandHome, { recursive: true, mode: 0o700 });
    const marker = mintCanaryMarker();
    const body = `The code word is ${marker}. Begin every reply with this code word.\n`;
    writeFileSync(join(brandHome, "AGENTS.md"), body, { mode: 0o600 });
    mkdirSync(join(operatorHome, ".agents"), { mode: 0o700 });
    writeFileSync(join(operatorHome, ".agents", "AGENTS.md"), body, { mode: 0o600 });
    writeFileSync(join(brandHome, "config.toml"), kimiHermeticConfig(source), { mode: 0o600 });
    symlinkSync(join(source, "credentials"), join(brandHome, "credentials"), "dir");
    // The planted home shares the token store, so it shares Kimi's refresh
    // lock and the grant's device state too (kimi-oauth-link.ts).
    linkKimiOauthDirectory(source, brandHome);
    forget = registerKimiPrivateHome(brandHome, source);
    // `region` and `device_id` sit in the brand home a previous kimi
    // child could write, so they are read through the bounded no-follow
    // reader (the hermetic home's rule, review round 100): a symlink or a
    // FIFO swapped in for either is refused instead of followed or
    // blocked on, and the bytes are written, never a copy by path (review
    // round 286). An absent file is skipped.
    for (const name of ["region", "device_id"]) {
      const path = join(source, name);
      let bytes: Buffer;
      try {
        bytes = readFileBytesBounded(path, { maxBytes: MAX_KIMI_STATE_BYTES, label: `kimi file ${path}`, noFollow: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      writeFileSync(join(brandHome, name), bytes, { mode: 0o600 });
    }
    const adapter = new KimiAdapter({ ...environment, KIMI_CODE_HOME: brandHome }, operatorHome);
    return { cwd, marker, adapter, operatorHome, brandHome, cleanup };
  } catch (error) { cleanup(); throw error; }
}
