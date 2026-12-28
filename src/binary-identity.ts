import { statSync } from "node:fs";

/**
 * Identity of the binary we measured, so we can tell whether it was replaced.
 *
 * Reading a version means running the binary, which is a separate exec from the
 * launch that follows: an auto-updater can swap the file in between, and we
 * observed exactly that (identical commands reporting 1.18.11 and 1.18.18
 * minutes apart). Comparing inode, size, and mtime closes the case we have
 * actually seen. It does not make the check atomic, which is fine: scode is the
 * boundary, so a stale reading costs an inaccurate warning, not enforcement.
 */
export interface BinaryIdentity {
  inode: number;
  size: number;
  modifiedMs: number;
}

export const readBinaryIdentity = (binary: string): BinaryIdentity | null => {
  try {
    const stats = statSync(binary);
    return { inode: stats.ino, size: stats.size, modifiedMs: stats.mtimeMs };
  } catch {
    return null;
  }
};

export const binaryChanged = (
  before: BinaryIdentity | null,
  after: BinaryIdentity | null
): boolean => {
  if (!before || !after) return false;
  return (
    before.inode !== after.inode ||
    before.size !== after.size ||
    before.modifiedMs !== after.modifiedMs
  );
};
