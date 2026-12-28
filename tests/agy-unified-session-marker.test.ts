import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageRefusalError } from "../src/validation.js";
import { setup, cleanupAgyIsolation } from "./helpers/agy-isolation-setup.js";
import { AGY_UNIFIED_SESSION_MARKER, linkAgyLogin, mirrorAgyUnifiedSessionMarker } from "../src/agy-auth.js";
import { agySharedStateEntries } from "../src/adapters/agy-shared-state.js";
import { populateAgySessionPrivateHome, verifyAgySessionPrivateHome } from "../src/session/agy-private-home.js";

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

test("without an operator marker, a file with content stays and nothing outside the home is removed", () => {
  const { source, privateHome, to } = homes(null);
  mkdirSync(join(privateHome, ".gemini"));
  writeFileSync(to, "the home's own");
  mirrorAgyUnifiedSessionMarker(privateHome, source);
  expect(readFileSync(to, "utf8")).toBe("the home's own");
  const linked = homes(null);
  const elsewhere = join(linked.privateHome, "..", "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "antigravity-unified-session"), "");
  symlinkSync(elsewhere, join(linked.privateHome, ".gemini"));
  expect(() => mirrorAgyUnifiedSessionMarker(linked.privateHome, linked.source)).toThrow(UsageRefusalError);
  expect(existsSync(join(elsewhere, "antigravity-unified-session"))).toBe(true);
});
