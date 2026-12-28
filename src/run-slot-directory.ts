// Where the run-slot files live (src/run-slots.ts).

import { lstatSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { accountHome } from "./account-home.js";
import { spawnSyncGuarded } from "./guarded-spawn.js";

/** Whether `path` is a directory of user `uid`, links followed. */
function ownDirectory(path: string, uid: number): boolean {
  try {
    const info = statSync(path);
    return info.isDirectory() && info.uid === uid;
  } catch {
    return false;
  }
}

/** The account home on Linux when /etc/passwd does not list the user (LDAP,
 * SSSD): `getent` asks every configured source. `programs` are the places it
 * is looked for; a test names its own. */
export function getentHome(uid: number, programs: readonly string[] = ["/usr/bin/getent", "/bin/getent"]): string | null {
  for (const getent of programs) {
    let line: string;
    try {
      line = spawnSyncGuarded([getent, "passwd", String(uid)],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000, env: { PATH: "/usr/bin:/bin" } }).stdout.toString();
    } catch { continue; } // no such program
    const home = line.trim().split(":")[5];
    if (home !== undefined && isAbsolute(home) && home !== "/" && ownDirectory(home, uid)) return home;
  }
  return null;
}

function userHome(platform: NodeJS.Platform, uid: number): string | null {
  return accountHome() ?? (platform === "linux" ? getentHome(uid) : null);
}

/** This machine's name as one path component. */
function machineDirectory(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return /^\.*$/.test(safe) ? "localhost" : safe;
}

/** The slot directory: one per user and machine, whatever `$HOME` and the
 * XDG variables say. A run with a private HOME (hermetic homes, wrappers)
 * has its own values for them and must still share the user's one pool, so
 * the home comes from the user database and no variable is read.
 *
 * Every parent is a directory only this user can create names in. A name in
 * a shared directory such as /tmp is not used: another user could create it
 * first, and the cap would be refused for this user.
 *
 * On macOS the pool is under the account's home. Elsewhere it is in the
 * user's runtime directory (systemd's, on local tmpfs) when there is one, as
 * before. systemd removes that directory when the user's last login session
 * ends, so runs that outlive it no longer count. Without a runtime directory
 * the pool is under the account's home, in a directory named after the
 * machine: a home shared over NFS would otherwise turn the cap into one pool
 * for every host, and a host that lost its mount would keep its slots locked
 * on the server. With neither (a service user), this throws, and the run
 * warns and launches without the cap. */
export function runSlotDirectory(
  home?: string | null,
  platform: NodeJS.Platform = process.platform,
  uid: number = process.getuid?.() ?? -1,
  runtimeDirectory = `/run/user/${uid}`,
  machine: string = hostname()
): string {
  if (platform !== "darwin") {
    let runtime = false;
    try {
      const info = lstatSync(runtimeDirectory);
      runtime = info.isDirectory() && info.uid === uid;
    } catch { /* none */ }
    if (runtime) return join(runtimeDirectory, "codemux-run-slots");
  }
  const account = home === undefined ? userHome(platform, uid) : home;
  if (account === null) {
    throw new Error(platform === "darwin" ? "the account home could not be read from the user database"
      : `the user has no runtime directory ${runtimeDirectory} and no home directory of their own in the user database`);
  }
  return platform === "darwin"
    ? join(account, "Library", "Application Support", "codemux", "run-slots")
    : join(account, ".local", "state", "codemux", "run-slots", machineDirectory(machine));
}
