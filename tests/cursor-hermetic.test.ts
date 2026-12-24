/** Hermetic Cursor: a private HOME closes the user-level channels, and the
 * saved session token rides the child's environment (src/cursor-hermetic.ts). */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import {
  createCursorHermeticHome, cursorHermeticLoginEnv, cursorHomeAssignments, cursorPrivateLoginEnv, cursorPrivateStateRoot,
  cursorSessionHomePath, readCursorSessionToken, withholdCursorLoginStore, CURSOR_TOKEN_MIN_LIFETIME_MS,
} from "../src/cursor-hermetic.js";
import { assertCursorHermeticRequest } from "../src/cursor-hermetic-rules.js";
import { HERMETIC_CHECK_CHANNELS } from "../src/hermetic-check-channels.js";
import { hermeticShadowPaths } from "../src/hermetic-shadow.js";
import { buildCursorSessionCommand } from "../src/session/cursor-session.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/cursor-hermetic-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A token of the JWT shape with the given expiry; it is no credential. */
function token(expiresInMs: number, now = Date.now()): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor((now + expiresInMs) / 1000), type: "session" })}.sig`;
}

function fakeHome(name: string, auth?: unknown): { home: string; cursorDir: string; authFile: string } {
  const home = mkdtempSync(join(root, `${name}-`));
  const cursorDir = join(home, ".cursor");
  mkdirSync(cursorDir);
  const authFile = join(cursorDir, "auth.json");
  if (auth !== undefined) writeFileSync(authFile, typeof auth === "string" ? auth : JSON.stringify(auth));
  return { home, cursorDir, authFile };
}

const adapterFor = (home: string, extra: Record<string, string> = {}) =>
  new CursorAdapter((name) => (name === "cursor-agent" ? "/usr/local/bin/cursor-agent" : null), { HOME: home, PATH: "/usr/bin", ...extra });
const request = (extra: Partial<RunRequest> = {}): RunRequest =>
  ({ agent: "cursor", prompt: "hi", hermetic: true, sandboxed: true, ...extra }) as RunRequest;

describe("the private home", () => {
  test("is a fresh directory under the state root with a .cursor inside, removed by finalize", () => {
    const { cursorDir } = fakeHome("create");
    const made = createCursorHermeticHome(cursorDir);
    expect(made.home.startsWith(join(cursorDir, ".codemux-hermetic"))).toBe(true);
    expect(statSync(made.home).mode & 0o777).toBe(0o700);
    expect(statSync(cursorPrivateStateRoot(made.home)).isDirectory()).toBe(true);
    // Nothing of the operator's is in it: no login file, no rules.
    expect(readdirSync(cursorPrivateStateRoot(made.home))).toEqual([]);
    made.finalize();
    expect(existsSync(made.home)).toBe(false);
    made.finalize();
  });

  test("a print-only preview creates nothing and is marked", () => {
    const { cursorDir } = fakeHome("preview");
    const made = createCursorHermeticHome(cursorDir, true);
    expect(made.preview).toBe(true);
    expect(existsSync(join(cursorDir, ".codemux-hermetic"))).toBe(false);
  });

  test("the assignments move HOME, the config directory and the data directory", () => {
    expect(cursorHomeAssignments("/p/home")).toEqual(["env", "HOME=/p/home", "CURSOR_CONFIG_DIR=/p/home/.cursor", "CURSOR_DATA_DIR=/p/home/.cursor"]);
    expect(cursorSessionHomePath("/h/.cursor", "abc")).toBe("/h/.cursor/.codemux-hermetic/session-abc");
  });
});

describe("the login handed to a private home", () => {
  test("is the saved access token, with the memory store", () => {
    const access = token(86_400_000);
    const { authFile } = fakeHome("login", { accessToken: access, refreshToken: "refresh-value-not-used" });
    const env = cursorPrivateLoginEnv(authFile, {});
    expect(env).toEqual({ AGENT_CLI_CREDENTIAL_STORE: "memory", CURSOR_AUTH_TOKEN: access });
    // The refresh token is never handed over.
    expect(JSON.stringify(env)).not.toContain("refresh-value-not-used");
  });

  test("an API key in the environment stands alone: no file is read", () => {
    const { authFile } = fakeHome("apikey");
    expect(cursorPrivateLoginEnv(authFile, { CURSOR_API_KEY: "key" })).toEqual({ AGENT_CLI_CREDENTIAL_STORE: "memory" });
  });

  test("a missing file, a link, a record without a token and a cut record are refused, with no token text", () => {
    const missing = fakeHome("missing");
    expect(() => readCursorSessionToken(missing.authFile)).toThrow(/needs a login it can hand to a private home/);
    const linked = fakeHome("linked");
    const real = join(linked.home, "real.json");
    writeFileSync(real, JSON.stringify({ accessToken: token(86_400_000) }));
    symlinkSync(real, linked.authFile);
    expect(() => readCursorSessionToken(linked.authFile)).toThrow(/needs a login/);
    expect(() => readCursorSessionToken(fakeHome("empty", { refreshToken: "x" }).authFile)).toThrow(/needs a login/);
    expect(() => readCursorSessionToken(fakeHome("cut", "{\"accessToken\":").authFile)).toThrow(/needs a login/);
  });

  test("a token that ends within ten minutes is refused; the message does not carry it", () => {
    const now = Date.now();
    const soon = token(CURSOR_TOKEN_MIN_LIFETIME_MS - 1000, now);
    const { authFile } = fakeHome("soon", { accessToken: soon });
    let message = "";
    try { readCursorSessionToken(authFile, now); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("ends within ten minutes");
    expect(message).not.toContain(soon);
    const fine = token(CURSOR_TOKEN_MIN_LIFETIME_MS + 60_000, now);
    expect(readCursorSessionToken(fakeHome("fine", { accessToken: fine }).authFile, now)).toBe(fine);
    // A token with no readable expiry is handed over as it is.
    expect(readCursorSessionToken(fakeHome("opaque", { accessToken: "opaque-token" }).authFile, now)).toBe("opaque-token");
  });

  test("a missing home and a preview read no login", () => {
    const { cursorDir } = fakeHome("nologin");
    expect(cursorHermeticLoginEnv(undefined, cursorDir, {})).toEqual({});
    expect(cursorHermeticLoginEnv({ home: "/x", preview: true, finalize: () => {} }, cursorDir, {})).toEqual({});
    expect(() => cursorHermeticLoginEnv({ home: "/x", finalize: () => {} }, cursorDir, {})).toThrow(/needs a login/);
  });

  test("the login store grant is withheld from the sandbox", () => {
    const sandbox: { loginStore?: boolean; noLoginStore?: boolean } = { loginStore: true };
    withholdCursorLoginStore(sandbox);
    expect(sandbox).toEqual({ loginStore: false, noLoginStore: true });
    withholdCursorLoginStore(undefined);
  });
});

describe("the adapter", () => {
  test("declares the hermetic mode", () => {
    expect(adapterFor(fakeHome("caps").home).capabilities().supportsHermetic).toBe(true);
  });

  test("a hermetic run launches in the private home and carries the login in its environment only", () => {
    const access = token(86_400_000);
    const { home } = fakeHome("run", { accessToken: access, refreshToken: access });
    const adapter = adapterFor(home);
    const sandbox: { loginStore?: boolean; noLoginStore?: boolean } = {};
    const context = adapter.prepareRun(request(), undefined, sandbox as never);
    try {
      const privateHome = context.cursorHermeticHome!.home;
      const command = adapter.buildRunCommand(request(), context);
      expect(command.slice(0, 5)).toEqual(["env", `HOME=${privateHome}`, `CURSOR_CONFIG_DIR=${privateHome}/.cursor`, `CURSOR_DATA_DIR=${privateHome}/.cursor`, "cursor-agent"]);
      expect(command.join(" ")).not.toContain(access);
      expect(adapter.getRunEnv(request(), context)).toEqual({ AGENT_CLI_CREDENTIAL_STORE: "memory", CURSOR_AUTH_TOKEN: access });
      expect(sandbox.noLoginStore).toBe(true);
      expect(existsSync(join(privateHome, ".cursor", "auth.json"))).toBe(false);
    } finally {
      adapter.cleanupRunSync(context);
    }
    expect(existsSync(context.cursorHermeticHome!.home)).toBe(false);
  });

  test("a run without a login is refused before a home is created", () => {
    const { home, cursorDir } = fakeHome("refused");
    expect(() => adapterFor(home).prepareRun(request())).toThrow(/needs a login/);
    expect(existsSync(join(cursorDir, ".codemux-hermetic"))).toBe(false);
  });

  test("a print-only preview reads no login and prints the preview home", () => {
    const { home, cursorDir } = fakeHome("print");
    const adapter = adapterFor(home);
    const context = adapter.prepareRun(request(), undefined, undefined, { printOnly: true });
    expect(adapter.buildRunCommand(request(), context)[1]).toBe(`HOME=${join(cursorDir, ".codemux-hermetic", "preview")}`);
    expect(adapter.getRunEnv(request(), context)).toEqual({});
    // A static preview passes no context.
    expect(adapter.buildRunCommand(request())[1]).toBe(`HOME=${join(cursorDir, ".codemux-hermetic", "unprepared")}`);
  });

  test("a plain run keeps the operator's home", () => {
    const adapter = adapterFor(fakeHome("plain").home);
    expect(adapter.buildRunCommand(request({ hermetic: false }))[0]).toBe("cursor-agent");
  });
});

describe("launch rules", () => {
  test("a variable the launch owns cannot be passed through", () => {
    for (const name of ["HOME", "CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR", "CURSOR_AUTH_TOKEN", "AGENT_CLI_CREDENTIAL_STORE"]) {
      expect(() => assertCursorHermeticRequest(request({ passthroughEnv: [name] }))).toThrow(`cursor --hermetic owns ${name}`);
    }
  });

  test("without the sandbox a run needs a clean directory named with --cwd", () => {
    expect(() => assertCursorHermeticRequest(request({ sandboxed: false }))).toThrow(/requires the sandbox \(-s\), or an explicit --cwd/);
    const clean = mkdtempSync(join(root, "clean-"));
    mkdirSync(join(clean, ".git"));
    assertCursorHermeticRequest(request({ sandboxed: false, cwd: clean }));
    writeFileSync(join(clean, "AGENTS.md"), "x");
    expect(() => assertCursorHermeticRequest(request({ sandboxed: false, cwd: clean }))).toThrow(/refuses project customization: .*AGENTS\.md/);
    // Inside the sandbox the same directory is accepted: the file is hidden.
    assertCursorHermeticRequest(request({ cwd: clean }));
    assertCursorHermeticRequest(request({ hermetic: false, sandboxed: false }));
  });

  test("the sandbox hides the project files Cursor loads, nested rule files included", () => {
    const project = mkdtempSync(join(root, "project-"));
    mkdirSync(join(project, ".git"));
    const work = join(project, "a");
    mkdirSync(join(work, "deep", ".cursor", "rules"), { recursive: true });
    mkdirSync(join(project, ".cursor"));
    mkdirSync(join(project, ".claude"));
    for (const file of [join(project, "CLAUDE.md"), join(work, "AGENTS.md"), join(work, ".cursorrules"), join(work, "deep", "AGENTS.md")]) writeFileSync(file, "x");
    expect(hermeticShadowPaths("cursor", work).sort()).toEqual([
      join(project, ".claude"), join(project, ".cursor"), join(project, "CLAUDE.md"),
      join(work, ".cursorrules"), join(work, "AGENTS.md"), join(work, "deep", ".cursor"), join(work, "deep", "AGENTS.md"),
    ].sort());
  });
});

describe("check and session", () => {
  test("the paired check plants a project rule file and drops --hermetic on the control", () => {
    const channel = HERMETIC_CHECK_CHANNELS.cursor;
    expect(channel.kind).toBe("channel");
    if (channel.kind !== "channel") return;
    expect(channel.location).toBe("cwd");
    expect(channel.control).toEqual({ drop: "hermetic" });
    expect(Object.keys(channel.files)).toEqual(["AGENTS.md"]);
    // The sandbox hides exactly that file from the hermetic probe.
    const cwd = mkdtempSync(join(root, "check-"));
    mkdirSync(join(cwd, ".git"));
    writeFileSync(join(cwd, "AGENTS.md"), "x");
    expect(hermeticShadowPaths("cursor", cwd)).toEqual([join(cwd, "AGENTS.md")]);
  });

  test("a hermetic session turn runs in the session's private home", () => {
    const id = "3e2a3c12-073a-4ea0-a156-1380981ade97";
    const argv = buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: true, hermeticHome: "/p/session" });
    expect(argv.slice(0, 5)).toEqual(["env", "HOME=/p/session", "CURSOR_CONFIG_DIR=/p/session/.cursor", "CURSOR_DATA_DIR=/p/session/.cursor", "cursor-agent"]);
    expect(buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: true })[0]).toBe("cursor-agent");
  });
});
