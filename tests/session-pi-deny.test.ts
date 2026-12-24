import { afterAll, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { PI_DENY_EXTENSION, PI_DENY_EXTENSION_NAME, PI_DENY_REASON, writePiDenyExtension } from "../src/session/pi-deny.js";
import { buildPiSessionCommand } from "../src/session/pi-session.js";

// Fixtures only: no pi process is started. Live on 2026-12-09 a pi session
// with --permission-policy deny refused a file write that the same session
// without the policy carried out.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/pi-deny-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";

test("pi takes the deny policy without --hermetic", () => {
  expect(SESSION_AGENTS.pi!.denyRules).toBe("native");
});

test("the extension blocks every tool call with the decline text", async () => {
  expect(PI_DENY_EXTENSION).toContain('pi.on("tool_call"');
  expect(PI_DENY_EXTENSION).not.toContain("import ");
  // Load it the way pi does: a default export that receives the extension API.
  const path = writePiDenyExtension(join(root, "load"));
  const handlers = new Map<string, (event: unknown) => Promise<unknown>>();
  const module = await import(path) as { default: (pi: { on: (name: string, handler: (event: unknown) => Promise<unknown>) => void }) => void };
  module.default({ on: (name, handler) => { handlers.set(name, handler); } });
  expect([...handlers.keys()]).toEqual(["tool_call"]);
  for (const toolName of ["bash", "write", "edit", "read"]) {
    expect(await handlers.get("tool_call")!({ toolName, input: {} })).toEqual({ block: true, reason: PI_DENY_REASON });
  }
});

test("the file is written privately, replaces a link, and refuses a directory", () => {
  const directory = join(root, "write");
  const path = writePiDenyExtension(directory);
  expect(path).toBe(join(directory, ".codemux", PI_DENY_EXTENSION_NAME));
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  // A link left in its place is removed, not written through.
  const target = join(root, "elsewhere.js");
  writeFileSync(target, "untouched");
  rmSync(path);
  symlinkSync(target, path);
  writePiDenyExtension(directory);
  expect(lstatSync(path).isSymbolicLink()).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("untouched");
  expect(readFileSync(path, "utf8")).toBe(PI_DENY_EXTENSION);
  rmSync(path);
  mkdirSync(path);
  expect(() => writePiDenyExtension(directory)).toThrow("cannot replace the directory");
});

test("a deny turn names the extension on the first and on a resumed turn, with and without tools", () => {
  const extension = "/state/.codemux/codemux-deny.js";
  for (const autonomy of ["read-only", "medium"] as const) {
    const argv = buildPiSessionCommand({ sessionId: ID, autonomy, hermetic: false, denyExtensionPath: extension });
    expect(argv[argv.indexOf(extension) - 1]).toBe("--extension");
  }
  const plain = buildPiSessionCommand({ sessionId: ID, autonomy: "medium", hermetic: false });
  expect(plain).not.toContain(extension);
  expect(plain.filter((value) => value === "--extension")).toEqual([]);
});

// Review of 2026-12-10: the session home is writable from inside the
// sandbox, so a link planted there must not redirect the launcher's write.
test("a symlinked home or holder directory is refused and nothing is written through it", () => {
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const home = join(root, "linked-holder");
  mkdirSync(home, { recursive: true });
  symlinkSync(outside, join(home, ".codemux"));
  expect(() => writePiDenyExtension(home)).toThrow("needs a real directory");
  expect(readdirSync(outside)).toEqual([]);
  const linkedHome = join(root, "linked-home");
  symlinkSync(outside, linkedHome);
  expect(() => writePiDenyExtension(linkedHome)).toThrow("needs a real directory");
  expect(readdirSync(outside)).toEqual([]);
});
