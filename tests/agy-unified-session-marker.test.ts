import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageRefusalError } from "../src/validation.js";
import { setup, cleanupAgyIsolation } from "./helpers/agy-isolation-setup.js";
import { AGY_UNIFIED_SESSION_MARKER, AGY_UNIFIED_SESSION_RECORD, linkAgyLogin, mirrorAgyUnifiedSessionMarker } from "../src/agy-auth.js";
import { agySharedStateEntries } from "../src/adapters/agy-shared-state.js";
import { populateAgySessionPrivateHome, verifyAgySessionPrivateHome } from "../src/session/agy-private-home.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";

afterEach(cleanupAgyIsolation);

// agy 1.6.4 selects its sign-in method from an empty file,
// ~/.gemini/antigravity-unified-session. A private home without it failed
// every hermetic run with "authentication required" while the same account
// worked under the real HOME (2026-12-27).

function homes(marker: string | null) {
  const { home } = setup(false);
  const source = join(home, "operator");
  const privateHome = join(home, "private");
  mkdirSync(join(source, ".gemini/antigravity-cli"), { recursive: true });
  mkdirSync(privateHome);
  if (marker !== null) writeFileSync(join(source, AGY_UNIFIED_SESSION_MARKER), marker, { mode: 0o600 });
  return { source, privateHome, to: join(privateHome, AGY_UNIFIED_SESSION_MARKER) };
}

for (const platform of ["darwin", "linux"] as const) {
  test(`linking the agy login gives a private home the operator's sign-in method marker (${platform})`, () => {
    const { source, privateHome, to } = homes("");
    linkAgyLogin(privateHome, source, platform);
    const stat = lstatSync(to);
    // The home's own empty file, not a link: the sandboxed child needs no
    // grant outside the home and cannot change the operator's file.
    expect(stat.isFile()).toBe(true);
    expect(stat.size).toBe(0);
    expect(stat.mode & 0o777).toBe(0o600);
    // A second link of the same home (a resumed session) changes nothing.
    linkAgyLogin(privateHome, source, platform);
    expect(lstatSync(to).isFile()).toBe(true);
  });
}

test("an operator without the marker gets none in the private home", () => {
  const { source, privateHome, to } = homes(null);
  linkAgyLogin(privateHome, source, "darwin");
  expect(existsSync(to)).toBe(false);
});

test("only the marker's presence is carried over: content in the operator's file is never copied", () => {
  const { source, privateHome, to } = homes("synthetic content a later agy version might store");
  mirrorAgyUnifiedSessionMarker(privateHome, source);
  expect(readFileSync(to, "utf8")).toBe("");
});

test("a directory at the operator's marker path is not a marker", () => {
  const { source, privateHome, to } = homes(null);
  mkdirSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  mirrorAgyUnifiedSessionMarker(privateHome, source);
  expect(existsSync(to)).toBe(false);
});

test("a regular file already at the marker's place is kept as it is", () => {
  const { source, privateHome, to } = homes("");
  mkdirSync(join(privateHome, ".gemini"));
  writeFileSync(to, "the home's own");
  mirrorAgyUnifiedSessionMarker(privateHome, source);
  expect(readFileSync(to, "utf8")).toBe("the home's own");
});

// Review of 2.3.2: an entry that agy cannot use as the file was accepted in
// silence, and the launch went on to "authentication required".
test("a link or a directory at the marker's place refuses, and nothing is written through a link", () => {
  const { source, privateHome, to } = homes("");
  const outside = join(privateHome, "..", "outside");
  writeFileSync(outside, "kept");
  mkdirSync(join(privateHome, ".gemini"));
  symlinkSync(outside, to);
  expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source)).toThrow(UsageRefusalError);
  expect(readFileSync(outside, "utf8")).toBe("kept");
  // A dangling link is not followed to create its target either.
  const dangling = homes("");
  mkdirSync(join(dangling.privateHome, ".gemini"));
  symlinkSync(join(dangling.privateHome, "..", "never-created"), dangling.to);
  expect(() => mirrorAgyUnifiedSessionMarker(dangling.privateHome, dangling.source)).toThrow("sign-in method file belongs");
  expect(existsSync(join(dangling.privateHome, "..", "never-created"))).toBe(false);
  const directory = homes("");
  mkdirSync(directory.to, { recursive: true });
  expect(() => mirrorAgyUnifiedSessionMarker(directory.privateHome, directory.source)).toThrow(UsageRefusalError);
});

test("an operator marker path that cannot be examined refuses with the path, not a raw error", () => {
  const { source, privateHome } = homes(null);
  symlinkSync("antigravity-unified-session", join(source, AGY_UNIFIED_SESSION_MARKER));
  expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source)).toThrow("cannot be examined (ELOOP)");
});

test("a private home whose .gemini is a link out of the home refuses; the marker is not created outside", () => {
  const { source, privateHome } = homes("");
  const elsewhere = join(privateHome, "..", "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(privateHome, ".gemini"));
  expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source)).toThrow(UsageRefusalError);
  expect(existsSync(join(elsewhere, "antigravity-unified-session"))).toBe(false);
});

test("the operator's own file is not touched", () => {
  const { source, privateHome } = homes("");
  const before = statSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  linkAgyLogin(privateHome, source, "darwin");
  const after = statSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.size).toBe(0);
});

// Review of 2.3.2: a plain sandboxed launch links the login first and then
// shares the operator's state entry by entry. The share list held the
// marker too, so its link collided with the file the login pass had made
// and the launch failed with EEXIST before agy started.
test("the share pass of a plain sandboxed launch leaves the marker to the login pass", () => {
  const { source, privateHome } = homes("");
  writeFileSync(join(source, ".gemini/settings.json"), "{}");
  linkAgyLogin(privateHome, source, "darwin");
  const entries = agySharedStateEntries(source, false);
  expect(entries.map((entry) => entry.relative)).toContain(".gemini/settings.json");
  expect(entries.map((entry) => entry.relative)).not.toContain(AGY_UNIFIED_SESSION_MARKER);
  // The adapter's own loop: every shared entry links into the home.
  for (const entry of entries) symlinkSync(entry.source, join(privateHome, entry.relative));
  expect(lstatSync(join(privateHome, AGY_UNIFIED_SESSION_MARKER)).isFile()).toBe(true);
});

test("resuming a session home made before 2.3.2 adds the marker", () => {
  const { source, privateHome, to } = homes("");
  const options = { environment: { HOME: source }, platform: "linux" as const };
  populateAgySessionPrivateHome(privateHome, options);
  unlinkSync(to);
  expect(verifyAgySessionPrivateHome(privateHome, options)).toBe("native");
  expect(lstatSync(to).isFile()).toBe(true);
  expect(statSync(to).size).toBe(0);
});

// Review of 2.3.2: a reused home kept the file after the operator had
// changed to a sign-in without it, so agy still selected the old method.
test("a resumed home drops the empty marker once the operator has none", () => {
  const { source, privateHome, to } = homes("");
  const options = { environment: { HOME: source }, platform: "linux" as const };
  populateAgySessionPrivateHome(privateHome, options);
  expect(existsSync(to)).toBe(true);
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  expect(verifyAgySessionPrivateHome(privateHome, options)).toBe("native");
  expect(existsSync(to)).toBe(false);
});

for (const owner of ["codemux", "caller"] as const) {
  test(`without an operator marker, a file with content, a link or a directory refuses and stays (${owner} home)`, () => {
    for (const plant of [
      (to: string) => writeFileSync(to, "the home's own"),
      (to: string) => symlinkSync("nowhere", to),
      (to: string) => mkdirSync(to),
    ]) {
      const { source, privateHome, to } = homes(null);
      mkdirSync(join(privateHome, ".gemini"));
      plant(to);
      const before = lstatSync(to);
      expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source, owner)).toThrow(UsageRefusalError);
      expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source, owner)).toThrow(to);
      expect(lstatSync(to).ino).toBe(before.ino);
    }
  });
}

test("without an operator marker, nothing outside the home is removed", () => {
  const linked = homes(null);
  const elsewhere = join(linked.privateHome, "..", "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "antigravity-unified-session"), "");
  symlinkSync(elsewhere, join(linked.privateHome, ".gemini"));
  expect(() => mirrorAgyUnifiedSessionMarker(linked.privateHome, linked.source)).toThrow(UsageRefusalError);
  expect(existsSync(join(elsewhere, "antigravity-unified-session"))).toBe(true);
});

/** Opens a caller-owned `--harness-home` the way a session does. */
function callerHome(marker: string | null) {
  const made = homes(marker);
  // A caller-owned home must be a canonical path; macOS's tmpdir is a link.
  const source = realpathSync(made.source);
  const dir = realpathSync(made.privateHome);
  const to = join(dir, AGY_UNIFIED_SESSION_MARKER);
  const cwd = join(dir, "..", "work");
  mkdirSync(cwd);
  const open = () => openCallerHarnessHome({
    agent: "agy", dir, cwd, sourceHome: source, blockedPaths: [source], sourceEnv: { HOME: source }, apiKeyAuth: false });
  return { source, dir, to, open };
}

test("a caller-owned home: an empty marker codemux did not make refuses the launch and is never deleted", () => {
  const { dir, to, open } = callerHome(null);
  mkdirSync(join(dir, ".gemini"));
  writeFileSync(to, "");
  expect(open).toThrow(UsageRefusalError);
  expect(open).toThrow(to);
  expect(lstatSync(to).isFile()).toBe(true);
});

test("a caller-owned home codemux used before still opens after the operator changed the sign-in method", () => {
  const { source, dir, to, open } = callerHome("");
  open().verify();
  expect(statSync(to).size).toBe(0);
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  open().verify();
  expect(existsSync(to)).toBe(false);
  expect(existsSync(join(dir, AGY_UNIFIED_SESSION_RECORD))).toBe(false);
});

test("a caller-owned home: a marker that replaced or rewrote codemux's own is not covered by the record", () => {
  for (const change of [
    (to: string) => { writeFileSync(`${to}.new`, ""); renameSync(`${to}.new`, to); },
    (to: string) => utimesSync(to, new Date(), new Date(Date.now() + 5_000)),
  ]) {
    const { source, to, open } = callerHome("");
    open();
    change(to);
    open(); // the operator still has the marker: any regular file serves
    unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
    expect(open).toThrow(to);
    expect(existsSync(to)).toBe(true);
  }
});

test("a caller-owned home: a link or a directory at the record's place is not followed, and only costs the removal", () => {
  const linked = callerHome("");
  const outside = join(linked.dir, "..", "outside");
  writeFileSync(outside, "kept");
  mkdirSync(join(linked.dir, ".gemini"));
  symlinkSync(outside, join(linked.dir, AGY_UNIFIED_SESSION_RECORD));
  linked.open();
  expect(readFileSync(outside, "utf8")).toBe("kept");
  const directory = callerHome("");
  mkdirSync(join(directory.dir, AGY_UNIFIED_SESSION_RECORD), { recursive: true });
  directory.open();
  unlinkSync(join(directory.source, AGY_UNIFIED_SESSION_MARKER));
  expect(directory.open).toThrow(directory.to);
  expect(existsSync(directory.to)).toBe(true);
});

// Review of 2.3.3: under a umask that strips the owner's read bit the record
// could not be read back, so codemux refused a home over its own file.
test("a caller home's record stays readable under a umask that strips the owner's read bit", () => {
  const { source, privateHome, to } = homes("");
  const before = process.umask(0o400);
  try { mirrorAgyUnifiedSessionMarker(privateHome, source, "caller"); }
  finally { process.umask(before); }
  expect(statSync(join(privateHome, ".gemini")).mode & 0o777).toBe(0o700);
  expect(statSync(join(privateHome, AGY_UNIFIED_SESSION_RECORD)).mode & 0o777).toBe(0o600);
  expect(statSync(to).mode & 0o777).toBe(0o600);
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  expect(existsSync(to)).toBe(false);
});

// Review of 2.3.3: the record's path was cleared before anything had shown
// that codemux wrote the entry there.
test("a caller's own entry at the record's path is never removed or followed", () => {
  const file = homes("");
  const record = join(file.privateHome, AGY_UNIFIED_SESSION_RECORD);
  mkdirSync(join(file.privateHome, ".gemini"));
  writeFileSync(record, "the caller's data\n");
  mirrorAgyUnifiedSessionMarker(file.privateHome, file.source, "caller");
  expect(lstatSync(file.to).isFile()).toBe(true);
  expect(readFileSync(record, "utf8")).toBe("the caller's data\n");
  // Without a record the marker counts as the caller's: refused, not removed.
  unlinkSync(join(file.source, AGY_UNIFIED_SESSION_MARKER));
  expect(() => mirrorAgyUnifiedSessionMarker(file.privateHome, file.source, "caller")).toThrow(UsageRefusalError);
  expect(existsSync(file.to)).toBe(true);

  const link = homes("");
  const outside = join(link.privateHome, "..", "outside");
  writeFileSync(outside, "1:2:3");
  mkdirSync(join(link.privateHome, ".gemini"));
  symlinkSync(outside, join(link.privateHome, AGY_UNIFIED_SESSION_RECORD));
  mirrorAgyUnifiedSessionMarker(link.privateHome, link.source, "caller");
  expect(lstatSync(join(link.privateHome, AGY_UNIFIED_SESSION_RECORD)).isSymbolicLink()).toBe(true);
  expect(readFileSync(outside, "utf8")).toBe("1:2:3");
});

test("an earlier record of codemux's own is replaced when it makes the marker again", () => {
  const { source, privateHome, to } = homes("");
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  unlinkSync(to);
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  expect(existsSync(to)).toBe(false);
});

// Review of 2026-12-28, edges 3: an empty file, or one that looks like
// "1:2:3", was taken for codemux's own record and replaced.
test.each(["", "1:2:3", "notes of the caller", "codemux"])("a caller's file at the record's path is kept: %p", (content) => {
  const { source, privateHome, to } = homes("");
  mkdirSync(join(privateHome, ".gemini"));
  const record = join(privateHome, AGY_UNIFIED_SESSION_RECORD);
  writeFileSync(record, content);
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  expect(readFileSync(record, "utf8")).toBe(content);
  // Without a record the marker counts as the home's own: refused, not removed.
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source, "caller")).toThrow("codemux has no record of making it");
  expect(existsSync(to)).toBe(true);
  expect(readFileSync(record, "utf8")).toBe(content);
});

test("a record names codemux and its purpose, and one from an earlier marker is replaced", () => {
  const { source, privateHome, to } = homes("");
  const record = join(privateHome, AGY_UNIFIED_SESSION_RECORD);
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  const first = readFileSync(record, "utf8");
  expect(first).toStartWith("codemux wrote this file: ");
  unlinkSync(to);
  writeFileSync(join(privateHome, "other"), ""); // so the new marker is another file
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  unlinkSync(join(source, AGY_UNIFIED_SESSION_MARKER));
  mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
  expect(existsSync(to)).toBe(false);
  expect(existsSync(record)).toBe(false);
});

test("a record in the form of version 2.3.3 counts only when it names this marker exactly", () => {
  for (const exact of [true, false]) {
    const { source, privateHome, to } = homes(null);
    mkdirSync(join(privateHome, ".gemini"));
    writeFileSync(to, "", { mode: 0o600 });
    const stat = lstatSync(to, { bigint: true });
    writeFileSync(join(privateHome, AGY_UNIFIED_SESSION_RECORD), `${stat.dev}:${stat.ino}:${stat.mtimeNs + (exact ? 0n : 1n)}`);
    if (exact) mirrorAgyUnifiedSessionMarker(privateHome, source, "caller");
    else expect(() => mirrorAgyUnifiedSessionMarker(privateHome, source, "caller")).toThrow("no record of making it");
    expect(existsSync(to)).toBe(!exact);
  }
});

test("in a home codemux manages, the refusal says what the entry is, not that a record is missing", () => {
  const { source, privateHome, to } = homes(null);
  mkdirSync(join(privateHome, ".gemini"));
  writeFileSync(to, "content");
  let message = "";
  try { mirrorAgyUnifiedSessionMarker(privateHome, source); } catch (error) { message = (error as Error).message; }
  expect(message).toContain("it is not the empty file codemux makes there");
  expect(message).not.toContain("no record");
  expect(readFileSync(to, "utf8")).toBe("content");
});
