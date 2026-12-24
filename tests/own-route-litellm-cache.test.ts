/** The disk cache of the litellm endpoint lookup
 * (src/own-route-litellm-cache.ts): only the first launch of a
 * configuration starts the harness's interpreter. The interpreter here is
 * a stand-in script in a directory laid out like a Python environment;
 * no harness and no model is started. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLitellm, runLitellmHelper, setLitellmResolverForTests, type LitellmQuery } from "../src/own-route-litellm.js";
import { installedVersions, litellmCacheFile, litellmCacheKey, readLitellmCache, writeLitellmCache } from "../src/own-route-litellm-cache.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-own-route-cache-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setLitellmResolverForTests(null));
const SECRET = "synthetic-key-that-must-not-reach-the-cache";
const ANSWER = "{\"codemux_own_route\": {\"entries\": [{\"model\": \"gpt-4o\", \"provider\": \"openai\", \"upstream\": \"https://api.openai.com/v1\", \"path\": \"/chat/completions\"}]}}";

/** An environment prefix with `bin/aider`, a stand-in `bin/python3` that counts its runs, and the packages' dist-info directories. */
function installed(versions: Record<string, string> | null = { litellm: "1.81.10", aider_chat: "0.86.2" }): { prefix: string; runs: () => number; packages: string } {
  const prefix = mkdtempSync(join(root, "prefix-"));
  const packages = join(prefix, "lib", "python3.12", "site-packages");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(packages, { recursive: true });
  for (const [name, version] of Object.entries(versions ?? {})) mkdirSync(join(packages, `${name}-${version}.dist-info`));
  const count = join(prefix, "runs");
  const python = join(prefix, "bin", "python3");
  writeFileSync(python, `#!/bin/sh\n/bin/cat > /dev/null\necho x >> ${count}\nprintf '%s\\n' '${ANSWER}'\n`);
  chmodSync(python, 0o755);
  writeFileSync(join(prefix, "bin", "aider"), `#!${python}\nimport sys\n`);
  chmodSync(join(prefix, "bin", "aider"), 0o755);
  return { prefix, packages, runs: () => existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0 };
}
/** One question, asked as a new process would ask it: the in-process answers are dropped first. */
function ask(query: LitellmQuery): ReturnType<typeof resolveLitellm> {
  setLitellmResolverForTests(runLitellmHelper);
  return resolveLitellm(query);
}
function setup(versions?: Record<string, string> | null) {
  const made = installed(versions);
  const home = mkdtempSync(join(root, "home-")), cwd = mkdtempSync(join(root, "cwd-"));
  const cacheFile = join(home, ".cache", "codemux", "own-route-litellm.json");
  const query = (extra: Partial<LitellmQuery> = {}, env: Record<string, string> = {}): LitellmQuery => ({ script: "aider", cwd, cacheFile,
    environment: { PATH: join(made.prefix, "bin"), HOME: home, OPENAI_API_KEY: SECRET, ...env }, aider: { model: "gpt-4o", settings_file: join(root, "settings.yml"), isolated: false }, ...extra });
  return { ...made, home, cwd, cacheFile, query };
}

test("the second launch of the same configuration does not start the interpreter", () => {
  const made = setup();
  const first = ask(made.query());
  expect(made.runs()).toBe(1);
  expect(ask(made.query())).toEqual(first);
  expect(ask(made.query())).toEqual(first);
  expect(made.runs()).toBe(1);
  expect(statSync(made.cacheFile).mode & 0o777).toBe(0o600);
  expect(statSync(join(made.home, ".cache", "codemux")).mode & 0o777).toBe(0o700);
});

test("the cache file holds no key and no digest of one: a key counts by its presence", () => {
  const made = setup();
  ask(made.query());
  expect(readFileSync(made.cacheFile, "utf8")).not.toContain(SECRET);
  // Another value of the same key is the same configuration.
  ask(made.query({}, { OPENAI_API_KEY: "another-synthetic-key" }));
  expect(made.runs()).toBe(1);
  const interpreter = join(made.prefix, "bin", "python3");
  expect(litellmCacheKey(made.query(), interpreter)).toBe(litellmCacheKey(made.query({}, { OPENAI_API_KEY: "another-synthetic-key" }), interpreter));
  // A key that appears or disappears can change the model Aider chooses.
  ask(made.query({}, { ANTHROPIC_API_KEY: SECRET }));
  expect(made.runs()).toBe(2);
});

test("what an endpoint depends on asks again: a base URL, the model, the versions, a file Aider loads", () => {
  const made = setup();
  ask(made.query());
  ask(made.query({}, { OPENAI_API_BASE: "https://gateway.test/v1" }));
  expect(made.runs()).toBe(2);
  ask(made.query({ aider: { model: "sonnet", settings_file: join(root, "settings.yml"), isolated: false } }));
  expect(made.runs()).toBe(3);
  ask(made.query({ aider: { model: "gpt-4o", settings_file: join(root, "settings.yml"), isolated: true } }));
  expect(made.runs()).toBe(4);
  // A home .env appears, then changes.
  writeFileSync(join(made.home, ".env"), "OPENAI_API_BASE=https://one.test/v1\n");
  ask(made.query());
  expect(made.runs()).toBe(5);
  writeFileSync(join(made.home, ".env"), "OPENAI_API_BASE=https://two.test/v1\n");
  utimesSync(join(made.home, ".env"), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  ask(made.query());
  expect(made.runs()).toBe(6);
  // Model settings in the working directory, and in the Git root above it.
  writeFileSync(join(made.cwd, ".aider.model.settings.yml"), "[]\n");
  ask(made.query());
  expect(made.runs()).toBe(7);
  mkdirSync(join(made.cwd, ".git"));
  mkdirSync(join(made.cwd, "sub"));
  ask(made.query({ cwd: join(made.cwd, "sub") }));
  expect(made.runs()).toBe(8);
  // A litellm upgrade.
  renameSync(join(made.packages, "litellm-1.81.10.dist-info"), join(made.packages, "litellm-1.82.0.dist-info"));
  ask(made.query());
  expect(made.runs()).toBe(9);
  // The upgrade asks again for every configuration; after that each is kept.
  ask(made.query({ cwd: join(made.cwd, "sub") }));
  expect(made.runs()).toBe(10);
  ask(made.query());
  ask(made.query({ cwd: join(made.cwd, "sub") }));
  expect(made.runs()).toBe(10);
});

test("no cache without versions, without a cache file, or for a failed answer", () => {
  const unversioned = setup(null);
  expect(installedVersions(join(unversioned.prefix, "bin", "python3"))).toBeNull();
  ask(unversioned.query()); ask(unversioned.query());
  expect(unversioned.runs()).toBe(2);
  expect(existsSync(unversioned.cacheFile)).toBe(false);
  const uncached = setup();
  ask(uncached.query({ cacheFile: null })); ask(uncached.query({ cacheFile: null }));
  expect(uncached.runs()).toBe(2);
  const failing = setup();
  writeFileSync(join(failing.prefix, "bin", "python3"), "#!/bin/sh\n/bin/cat > /dev/null\nexit 3\n");
  expect(ask(failing.query())).toHaveProperty("failed");
  expect(existsSync(failing.cacheFile)).toBe(false);
});

test("the versions are read from the dist-info names, and the file is in codemux's cache directory", () => {
  const made = installed({ litellm: "1.113.0", openhands: "1.16.0", openhands_sdk: "1.21.0", unrelated: "9" });
  expect(installedVersions(join(made.prefix, "bin", "python3"))).toBe("litellm=1.113.0,openhands=1.16.0,openhands_sdk=1.21.0");
  expect(litellmCacheFile({ HOME: "/home/someone" }, "linux")).toBe("/home/someone/.cache/codemux/own-route-litellm.json");
  expect(litellmCacheFile({ HOME: "/Users/someone" }, "darwin")).toBe("/Users/someone/Library/Caches/codemux/own-route-litellm.json");
  expect(litellmCacheFile({ HOME: "/home/someone", XDG_CACHE_HOME: "/var/cache/me" }, "linux")).toBe("/var/cache/me/codemux/own-route-litellm.json");
  expect(litellmCacheFile({ HOME: "relative" }, "linux")).toBeNull();
});

test("the file keeps the newest entries, and a broken file is the same as none", () => {
  const file = join(mkdtempSync(join(root, "store-")), "nested", "own-route-litellm.json");
  for (let index = 0; index < 70; index += 1) writeLitellmCache(file, `key-${index}`, { entries: [{ model: `m${index}` }] });
  expect(readLitellmCache(file, "key-0")).toBeNull();
  expect(readLitellmCache(file, "key-69")).toEqual({ entries: [{ model: "m69" }] });
  expect((JSON.parse(readFileSync(file, "utf8")) as { entries: unknown[] }).entries).toHaveLength(64);
  writeFileSync(file, "{ not json");
  expect(readLitellmCache(file, "key-69")).toBeNull();
  writeLitellmCache(file, "again", { entries: [] });
  expect(readLitellmCache(file, "again")).toEqual({ entries: [] });
});
