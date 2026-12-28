import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountHome } from "../src/account-home.js";
import { getentHome, runSlotDirectory } from "../src/run-slot-directory.js";

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/getent"))("getent names the account home of a user, and none for another user's", () => {
  const uid = process.getuid!();
  const listed = Bun.spawnSync(["/usr/bin/getent", "passwd", String(uid)]).stdout.toString().trim().split(":")[5];
  if (listed !== undefined && existsSync(listed) && statSync(listed).uid === uid) expect(getentHome(uid)).toBe(listed);
  // No such user.
  expect(getentHome(2_147_483_000)).toBeNull();
});

test("without a runtime directory the pool is under the home of the user database, never under $HOME", () => {
  const uid = process.getuid!(), home = accountHome() ?? getentHome(uid);
  const directory = () => runSlotDirectory(undefined, "linux", uid, "/nonexistent-runtime", "m");
  if (home === null) expect(directory).toThrow("user database");
  else expect(directory()).toBe(join(home, ".local/state/codemux/run-slots/m"));
});

// macOS has no getent, so a stand-in covers the parsing on every platform.
test("a getent answer counts only for an absolute home directory of the user", () => {
  const directory = mkdtempSync(join(tmpdir(), "codemux-getent-")), uid = process.getuid!();
  try {
    const getent = join(directory, "getent");
    const answer = (home: string, exit = 0) => {
      writeFileSync(getent, `#!/bin/sh\n[ "$1" = passwd ] && [ "$2" = ${uid} ] || exit 2\nprintf 'u:x:${uid}:1::%s:/bin/sh\\n' '${home}'\nexit ${exit}\n`);
      chmodSync(getent, 0o700);
      return getentHome(uid, [join(directory, "missing"), getent]);
    };
    expect(answer(directory)).toBe(directory);
    expect(answer("relative")).toBeNull();
    expect(answer("/")).toBeNull();
    expect(answer("")).toBeNull();
    expect(answer(join(directory, "absent"))).toBeNull();
    expect(answer(getent)).toBeNull(); // a file, not a directory
    expect(getentHome(uid, [])).toBeNull();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
