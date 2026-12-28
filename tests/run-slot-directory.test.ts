import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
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
