import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageRefusalError } from "../src/validation.js";
import { setup, cleanupAgyIsolation } from "./helpers/agy-isolation-setup.js";
import { AGY_API_KEY_SESSION_REFUSAL, populateAgySessionPrivateHome, verifyAgySessionPrivateHome, settledAgyHarnessHome } from "../src/session/agy-private-home.js";
import { AGY_FILE_TOKEN, AGY_NATIVE_PATHS, agyLoginPaths, linkAgyLogin } from "../src/agy-auth.js";
import { buildScodeCommand } from "../src/sandbox.js";
afterEach(cleanupAgyIsolation);

function fixture() {
  const { home } = setup(false);
  const source = join(home, "operator");
  const privateHome = join(home, "private");
  mkdirSync(privateHome);
  mkdirSync(join(source, "Library/Keychains"), { recursive: true });
  // An empty file with the login keychain's name: a private home must resolve
  // a default keychain through its link (src/darwin-keychain-home.ts).
  writeFileSync(join(source, "Library/Keychains/login.keychain-db"), "");
  mkdirSync(join(source, "Library/Preferences"), { recursive: true });
  mkdirSync(join(source, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(source, AGY_NATIVE_PATHS[1]), "synthetic preferences");
  writeFileSync(join(source, AGY_FILE_TOKEN), "synthetic token");
  return { source, privateHome, options: { environment: { HOME: source } } };
}

test("private HOME links native paths without copying or inspecting their contents", () => {
  const { source, privateHome } = fixture();
  linkAgyLogin(privateHome, source, "darwin");
  for (const relative of [...AGY_NATIVE_PATHS, AGY_FILE_TOKEN]) {
    expect(readlinkSync(join(privateHome, relative))).toBe(join(source, relative));
  }
  linkAgyLogin(privateHome, source, "darwin");
  // Atomic replacement at the source remains visible, unlike a credential copy.
  writeFileSync(join(source, "replacement"), "refreshed synthetic token");
  renameSync(join(source, "replacement"), join(source, AGY_FILE_TOKEN));
  expect(readFileSync(join(privateHome, AGY_FILE_TOKEN), "utf8")).toBe("refreshed synthetic token");
});

test("missing optional preferences and non-macOS homes do not require native paths", () => {
  const { home } = setup(false);
  linkAgyLogin(join(home, "private"), join(home, "missing"), "darwin");
  expect(existsSync(join(home, "private"))).toBe(false);
  expect(agyLoginPaths(home, "linux")).toEqual([]);
  const { source, privateHome } = fixture();
  linkAgyLogin(privateHome, source, "linux");
  expect(existsSync(join(privateHome, "Library"))).toBe(false);
  expect(readlinkSync(join(privateHome, AGY_FILE_TOKEN))).toBe(join(source, AGY_FILE_TOKEN));
});

test("an existing different login link is never overwritten", () => {
  const { source, privateHome } = fixture();
  mkdirSync(join(privateHome, "Library"), { recursive: true });
  symlinkSync(source, join(privateHome, AGY_NATIVE_PATHS[0]));
  expect(() => linkAgyLogin(privateHome, source, "darwin")).toThrow("already links somewhere other than");
  expect(readlinkSync(join(privateHome, AGY_NATIVE_PATHS[0]))).toBe(source);
});

test("a real file or directory at a link's place refuses by name and is never deleted", () => {
  // Review round 4, edges 1: readlink on a non-link threw a raw EINVAL.
  for (const relative of [AGY_FILE_TOKEN, AGY_NATIVE_PATHS[0]]) {
    const { source, privateHome } = fixture();
    const own = join(privateHome, relative);
    if (relative === AGY_FILE_TOKEN) {
      mkdirSync(dirname(own), { recursive: true });
      writeFileSync(own, "the home's own login");
    } else {
      // A directory with its own content; an empty one is replaced (next test).
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "own.keychain-db"), "the home's own keychain");
    }
    let thrown: unknown;
    try { linkAgyLogin(privateHome, source, "darwin"); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toContain(`holds its own file or directory at ${own}`);
    expect((thrown as Error).message).not.toContain("EINVAL");
    expect(lstatSync(own).isSymbolicLink()).toBe(false);
    if (relative === AGY_FILE_TOKEN) expect(readFileSync(own, "utf8")).toBe("the home's own login");
  }
});

test("an empty Keychains directory in the home is replaced by the link, as for every private home", () => {
  // docs/isolation.md promises it; agy's own link step ran first and refused the directory.
  const { source, privateHome } = fixture();
  mkdirSync(join(privateHome, AGY_NATIVE_PATHS[0]), { recursive: true });
  linkAgyLogin(privateHome, source, "darwin");
  expect(readlinkSync(join(privateHome, AGY_NATIVE_PATHS[0]))).toBe(join(source, AGY_NATIVE_PATHS[0]));
  // The file token's place gets no such treatment: a directory there still refuses.
  const other = fixture();
  mkdirSync(join(other.privateHome, AGY_FILE_TOKEN), { recursive: true });
  expect(() => linkAgyLogin(other.privateHome, other.source, "darwin")).toThrow(UsageRefusalError);
});

test("a token link must name the source path itself; only the Keychains directory may match by target (review round 5)", () => {
  // The source token is a link. A destination link straight to its current
  // target would stay on the old credential when the source is retargeted.
  const { source, privateHome } = fixture();
  const real = join(source, "real-token");
  writeFileSync(real, "synthetic token");
  rmSync(join(source, AGY_FILE_TOKEN));
  symlinkSync(real, join(source, AGY_FILE_TOKEN));
  mkdirSync(dirname(join(privateHome, AGY_FILE_TOKEN)), { recursive: true });
  symlinkSync(real, join(privateHome, AGY_FILE_TOKEN));
  expect(() => linkAgyLogin(privateHome, source, "darwin")).toThrow(/already links somewhere other than/);
  // The Keychains directory under another spelling of the same directory passes.
  const other = fixture();
  const alias = join(dirname(other.source), "operator-alias");
  symlinkSync(other.source, alias);
  mkdirSync(join(other.privateHome, "Library"));
  symlinkSync(join(alias, AGY_NATIVE_PATHS[0]), join(other.privateHome, AGY_NATIVE_PATHS[0]));
  linkAgyLogin(other.privateHome, other.source, "darwin");
  // The preference file gets the same allowance (review round 11): codemux
  // links the account's file, which is the same file under another name.
  const third = fixture();
  const aliased = join(dirname(third.source), "operator-alias-2");
  symlinkSync(third.source, aliased);
  mkdirSync(join(third.privateHome, "Library", "Preferences"), { recursive: true });
  symlinkSync(join(aliased, AGY_NATIVE_PATHS[1]), join(third.privateHome, AGY_NATIVE_PATHS[1]));
  linkAgyLogin(third.privateHome, third.source, "darwin");
});

test("a resume replaces an empty Keychains directory left where the link was; one with content still refuses (review round 7)", () => {
  const { source, privateHome, options } = fixture();
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" });
  const link = join(privateHome, AGY_NATIVE_PATHS[0]);
  rmSync(link);
  mkdirSync(link);
  expect(verifyAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" })).toBe("native");
  expect(readlinkSync(link)).toBe(join(source, AGY_NATIVE_PATHS[0]));
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "own.keychain-db"), "");
  expect(() => verifyAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" })).toThrow("login link was replaced");
});

test("a resume never removes a directory outside the home when Library became a link (review round 11)", () => {
  const { privateHome, options } = fixture();
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" });
  const outside = join(dirname(privateHome), "outside-library");
  mkdirSync(join(outside, "Keychains"), { recursive: true });
  rmSync(join(privateHome, "Library"), { recursive: true });
  symlinkSync(outside, join(privateHome, "Library"));
  expect(() => verifyAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" })).toThrow(UsageRefusalError);
  expect(existsSync(join(outside, "Keychains"))).toBe(true);
});

test("a session resumed with an API key now set stays on the sign-in and prints nothing (2.3.0)", () => {
  const { privateHome, options } = fixture();
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" });
  const written: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    const withKey = { ...options, platform: "darwin" as const, environment: { ...options.environment, GEMINI_API_KEY: "k" } };
    expect(verifyAgySessionPrivateHome(privateHome, withKey)).toBe("native");
    expect(written.join("")).toBe("");
  } finally { process.stderr.write = original; }
});

test("a session home made with a key in the environment links the native login like any other (2.3.0)", () => {
  // Until 2.3.0 a key selected an api-key arm with no login link, and agy,
  // which ignores the key unless its own settings select it, found no sign-in.
  const { source, privateHome, options } = fixture();
  const withKey = { ...options, platform: "linux" as const, environment: { ...options.environment, GEMINI_API_KEY: "synthetic" } };
  expect(populateAgySessionPrivateHome(privateHome, withKey)).toBe("native");
  expect(readlinkSync(join(privateHome, AGY_FILE_TOKEN))).toBe(join(source, AGY_FILE_TOKEN));
  expect(readFileSync(join(privateHome, ".codemux-login"), "utf8")).toBe("native");
});

test("sessions populate and resume their live login without requiring an API key", () => {
  const { source, privateHome, options } = fixture();
  expect(populateAgySessionPrivateHome(privateHome, options)).toBe("native");
  expect(verifyAgySessionPrivateHome(privateHome, options)).toBe("native");
  expect(readFileSync(join(source, AGY_FILE_TOKEN), "utf8")).toBe("synthetic token");
  expect(settledAgyHarnessHome(join(source, "run-1"), "conversation")).toBe(join(source, "session-conversation/.gemini/antigravity-cli"));
});

test("a login path the operator gained since the last turn is linked on resume; a replaced or changed link refuses", () => {
  const { source, privateHome, options } = fixture();
  rmSync(join(source, AGY_FILE_TOKEN));
  rmSync(join(source, AGY_NATIVE_PATHS[1]));
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" });
  expect(existsSync(join(privateHome, AGY_FILE_TOKEN))).toBe(false);
  // The operator logs in with a file token and gains a preference file.
  writeFileSync(join(source, AGY_FILE_TOKEN), "synthetic token");
  writeFileSync(join(source, AGY_NATIVE_PATHS[1]), "synthetic preferences");
  expect(verifyAgySessionPrivateHome(privateHome, { ...options, platform: "darwin" })).toBe("native");
  for (const relative of [AGY_FILE_TOKEN, AGY_NATIVE_PATHS[1]]) {
    expect(readlinkSync(join(privateHome, relative))).toBe(join(source, relative));
  }
  // agy saves its token by renaming a new file over the link (1.6.5, live
  // 2026-12-29). The link is put back; the child's file is not used, and the
  // operator's token stays as it was.
  rmSync(join(privateHome, AGY_FILE_TOKEN));
  writeFileSync(join(privateHome, AGY_FILE_TOKEN), "a login stored in the private home");
  expect(verifyAgySessionPrivateHome(privateHome, options)).toBe("native");
  expect(readlinkSync(join(privateHome, AGY_FILE_TOKEN))).toBe(join(source, AGY_FILE_TOKEN));
  expect(readFileSync(join(source, AGY_FILE_TOKEN), "utf8")).toBe("synthetic token");
  expect(readdirSync(dirname(join(privateHome, AGY_FILE_TOKEN))).filter((name) => name.includes("codemux-"))).toEqual([]);
  // A directory there is nothing agy writes, and it is refused.
  rmSync(join(privateHome, AGY_FILE_TOKEN));
  mkdirSync(join(privateHome, AGY_FILE_TOKEN));
  expect(() => verifyAgySessionPrivateHome(privateHome, options)).toThrow("login link was replaced");
  rmSync(join(privateHome, AGY_FILE_TOKEN), { recursive: true });
  symlinkSync(join(source, "elsewhere"), join(privateHome, AGY_FILE_TOKEN));
  expect(() => verifyAgySessionPrivateHome(privateHome, options)).toThrow("login link changed");
});

test("a resume never replaces the operator's own token when the token's directory became a link", () => {
  const { source, privateHome, options } = fixture();
  populateAgySessionPrivateHome(privateHome, options);
  const parent = dirname(join(privateHome, AGY_FILE_TOKEN));
  rmSync(parent, { recursive: true });
  symlinkSync(dirname(join(source, AGY_FILE_TOKEN)), parent);
  expect(() => verifyAgySessionPrivateHome(privateHome, options)).toThrow(UsageRefusalError);
  expect(lstatSync(join(source, AGY_FILE_TOKEN)).isFile()).toBe(true);
  expect(readFileSync(join(source, AGY_FILE_TOKEN), "utf8")).toBe("synthetic token");
});

test("a pre-2.3.0 api-key home is refused on resume with a line that says why, and is left as it was (2.3.0)", () => {
  const { privateHome, options } = fixture();
  const withKey = { ...options, platform: "linux" as const, environment: { ...options.environment, GEMINI_API_KEY: "synthetic" } };
  // The home as 2.2.0 left it: the api-key marker and no login link.
  populateAgySessionPrivateHome(privateHome, withKey);
  rmSync(join(privateHome, AGY_FILE_TOKEN));
  writeFileSync(join(privateHome, ".codemux-login"), "api-key");
  const refusal = "this agy session was created by an earlier codemux on an API key (GEMINI_API_KEY or GOOGLE_API_KEY); " +
    "codemux 2.3.0 and later run agy on its sign-in only and cannot resume it; start a new session";
  expect(AGY_API_KEY_SESSION_REFUSAL).toBe(refusal);
  // With the key, without it, on either platform: the same one line, and no link is added.
  for (const variant of [withKey, { ...options, platform: "linux" as const }, { ...withKey, platform: "darwin" as const }]) {
    let thrown: unknown;
    try { verifyAgySessionPrivateHome(privateHome, variant); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toBe(refusal);
    expect(lstatSync(join(privateHome, AGY_FILE_TOKEN), { throwIfNoEntry: false })).toBeUndefined();
  }
  expect(readFileSync(join(privateHome, ".codemux-login"), "utf8")).toBe("api-key");
});

test("no key, kept key, scrubbed key or blank key changes a session home: always the sign-in", () => {
  const { source, options } = fixture();
  const variants = [
    { GOOGLE_API_KEY: "synthetic" }, { GEMINI_API_KEY: "synthetic" }, { GEMINI_API_KEY: "   " }, {},
  ];
  variants.forEach((keys, index) => {
    const dir = join(options.environment.HOME!, `variant-${index}`);
    mkdirSync(dir);
    const variant = { ...options, platform: "linux" as const, environment: { ...options.environment, ...keys } };
    expect(populateAgySessionPrivateHome(dir, variant)).toBe("native");
    expect(readlinkSync(join(dir, AGY_FILE_TOKEN))).toBe(join(source, AGY_FILE_TOKEN));
    expect(verifyAgySessionPrivateHome(dir, variant)).toBe("native");
  });
});

test("an unrecognized marker still refuses the resume", () => {
  const { privateHome, options } = fixture();
  populateAgySessionPrivateHome(privateHome, options);
  writeFileSync(join(privateHome, ".codemux-login"), "unknown-arm", { mode: 0o600 });
  expect(() => verifyAgySessionPrivateHome(privateHome, options))
    .toThrow("lacks its recorded authentication configuration");
});

test.each([false, true])("plain and hermetic run homes retain native and file login: hermetic=%s", (hermetic) => {
  const { adapter, request, home } = setup(false);
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(home, AGY_FILE_TOKEN), "synthetic-token");
  const context = adapter.prepareRun({ ...request, hermetic });
  expect(readlinkSync(join(context.agyProbe!.home!, AGY_FILE_TOKEN))).toBe(join(home, AGY_FILE_TOKEN));
  adapter.cleanupRunSync(context);
  expect(readFileSync(join(home, AGY_FILE_TOKEN), "utf8")).toBe("synthetic-token");
});

test("sandbox grants native Keychain paths only with opt-in and honors an explicit caller block", () => {
  const { source } = fixture();
  const denied = buildScodeCommand(["agy"], source, "read-only", { agentId: "agy" }, "scode", { HOME: source });
  const command = buildScodeCommand(["agy"], source, "read-only", { agentId: "agy", loginStore: true }, "scode", { HOME: source }, true);
  // The file token is agy's own state file and needs no opt-in.
  expect(denied[denied.indexOf(join(source, AGY_FILE_TOKEN)) - 1]).toBe("--allow");
  const paths = [join(source, AGY_FILE_TOKEN), ...agyLoginPaths(source)];
  for (const path of paths) {
    if (path !== join(source, AGY_FILE_TOKEN)) expect(denied).not.toContain(path);
    expect(command[command.indexOf(path) - 1]).toBe(path.endsWith("com.apple.security.plist") ? "--allow-ro" : "--allow");
  }
  expect(() => buildScodeCommand(["agy"], source, "read-only", { agentId: "agy", loginStore: true, blockPaths: [source] }, "scode", { HOME: source }, true)).toThrow();
});

test("a symlink planted on the way to a login link is never followed", () => {
  // Review round 5, security 4: a recursive mkdir followed a child-planted
  // `Library` or `.gemini/antigravity-cli` link and created the login link outside the home.
  const { source, privateHome, options } = fixture();
  const outside = join(dirname(privateHome), "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(privateHome, "Library"));
  expect(() => linkAgyLogin(privateHome, source, "darwin")).toThrow(join(privateHome, "Library"));
  expect(readdirSync(outside)).toEqual([]);
  rmSync(join(privateHome, "Library"));
  // A resumed session home: the child replaced the state directory with a link.
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "linux" });
  rmSync(join(privateHome, ".gemini/antigravity-cli"), { recursive: true });
  symlinkSync(outside, join(privateHome, ".gemini/antigravity-cli"));
  let refusal: unknown;
  try { verifyAgySessionPrivateHome(privateHome, { ...options, platform: "linux" }); } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(UsageRefusalError);
  expect((refusal as Error).message).toContain(join(privateHome, ".gemini/antigravity-cli"));
  expect(readdirSync(outside)).toEqual([]);
  // A regular file in a directory's place refuses the same way.
  rmSync(join(privateHome, ".gemini/antigravity-cli"));
  writeFileSync(join(privateHome, ".gemini/antigravity-cli"), "not a directory");
  expect(() => linkAgyLogin(privateHome, source, "linux")).toThrow("symbolic link or a file");
});

test("a HOME that ends in a separator still links a gained login path at its real place on resume", () => {
  const { source, privateHome, options } = fixture();
  rmSync(join(source, AGY_FILE_TOKEN));
  populateAgySessionPrivateHome(privateHome, { ...options, platform: "linux" });
  writeFileSync(join(source, AGY_FILE_TOKEN), "synthetic token");
  const slashed = { ...options, environment: { HOME: `${source}/` }, platform: "linux" as const };
  expect(verifyAgySessionPrivateHome(privateHome, slashed)).toBe("native");
  expect(lstatSync(join(privateHome, AGY_FILE_TOKEN)).isSymbolicLink()).toBe(true);
  expect(readdirSync(privateHome).some((name) => name.startsWith("gemini") || name.startsWith("ibrary"))).toBe(false);
});

test("a resumed home whose .gemini directory became a link out of the home refuses when the operator has no token (final review)", () => {
  // lstat on the token alone followed the link and reported nothing there.
  const { source, privateHome, options } = fixture();
  rmSync(join(source, AGY_FILE_TOKEN));
  const outside = join(dirname(privateHome), "outside-state");
  mkdirSync(join(outside, "antigravity-cli"), { recursive: true });
  for (const [link, target] of [[".gemini", outside], [".gemini/antigravity-cli", join(outside, "antigravity-cli")]] as const) {
    rmSync(join(privateHome, ".gemini"), { recursive: true, force: true });
    mkdirSync(dirname(join(privateHome, link)), { recursive: true });
    symlinkSync(target, join(privateHome, link));
    writeFileSync(join(privateHome, ".codemux-login"), "native");
    expect(() => verifyAgySessionPrivateHome(privateHome, { ...options, platform: "linux" })).toThrow("where the home needs its own directory");
  }
  rmSync(outside, { recursive: true });
});

test("a resumed home with a token file of its own refuses when the operator has no token (review agy6)", () => {
  // The resume checked only the login paths that exist under the operator
  // home, so a regular token left in the private home was never looked at.
  const { source, privateHome, options } = fixture();
  rmSync(join(source, AGY_FILE_TOKEN));
  mkdirSync(join(privateHome, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(privateHome, AGY_FILE_TOKEN), "a token stored in the private home");
  writeFileSync(join(privateHome, ".codemux-login"), "native");
  expect(() => verifyAgySessionPrivateHome(privateHome, { ...options, platform: "linux" })).toThrow("holds its own entry");
  expect(readFileSync(join(privateHome, AGY_FILE_TOKEN), "utf8")).toBe("a token stored in the private home");
  // Codemux's own link, left dangling while the operator is signed out, resumes.
  rmSync(join(privateHome, AGY_FILE_TOKEN));
  symlinkSync(join(source, AGY_FILE_TOKEN), join(privateHome, AGY_FILE_TOKEN));
  expect(verifyAgySessionPrivateHome(privateHome, { ...options, platform: "linux" })).toBe("native");
});
