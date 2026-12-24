/** Review 17, edges 10: a staging file is removed on every failure path
 * of fs-durable.ts. A failed chmod, write or fsync happens before the
 * caller reaches its own rename cleanup, so nothing else removes it. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durableFs, openStagingSync, stageExclusiveSync } from "../src/fs-durable.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-durable-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const real = { ...durableFs };
afterEach(() => { Object.assign(durableFs, real); });
const fresh = (): string => mkdtempSync(join(root, "case-"));
const refuse = (code: string) => (): never => { throw Object.assign(new Error(`${code}: injected`), { code }); };

test("a staging file whose mode cannot be set is removed", () => {
  const directory = fresh();
  durableFs.fchmodSync = refuse("EPERM");
  expect(() => openStagingSync(join(directory, "staged.tmp"), 0o600)).toThrow("EPERM");
  expect(readdirSync(directory)).toEqual([]);
});

test.each(["writeFileSync", "fsyncSync", "closeSync"] as const)("a staging file is removed when %s fails", (step) => {
  const directory = fresh();
  const close = real.closeSync;
  // A refused close still releases the descriptor, so the test leaks none.
  durableFs[step] = step === "closeSync" ? ((fd: number) => { close(fd); refuse("EIO")(); }) as never : refuse("ENOSPC") as never;
  expect(() => stageExclusiveSync(join(directory, "staged.tmp"), "payload", 0o600)).toThrow(step === "closeSync" ? "EIO" : "ENOSPC");
  expect(readdirSync(directory)).toEqual([]);
});

test("a staged file that was written stays for the caller's rename, and the first failure is the one reported", () => {
  const directory = fresh();
  stageExclusiveSync(join(directory, "staged.tmp"), "payload", 0o600);
  expect(readdirSync(directory)).toEqual(["staged.tmp"]);
  // The removal failing too does not replace the write's error.
  durableFs.writeFileSync = refuse("ENOSPC") as never;
  (durableFs as { unlinkSync?: unknown }).unlinkSync = refuse("EACCES");
  expect(() => stageExclusiveSync(join(directory, "second.tmp"), "payload", 0o600)).toThrow("ENOSPC");
});
