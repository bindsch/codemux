// `check --hermetic --session -a claude` on Linux (live gate, 2026-12-29): the
// comparison session answered "Not logged in". Its configuration directory,
// which holds the login copy and the code word, was in the temporary
// directory, and the Linux sandbox does not contain that directory.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGY_FILE_TOKEN, linkAgyCheckLogin } from "../src/agy-auth.js";
import { sessionScratchParent } from "../src/hermetic-session-canary-driver.js";
import { plantHarnessHomeCanary } from "../src/hermetic-session-canary-home.js";
import { plantSessionCanary } from "../src/hermetic-session-canary.js";
import { kimiAccountHomeGrants } from "../src/session/kimi-account-home-grants.js";

test("the Claude session check keeps its configuration directory in HOME on Linux", () => {
  expect(sessionScratchParent("linux")).toBe(process.env.HOME || homedir());
  expect(sessionScratchParent("darwin")).toBe(tmpdir());
});

test.skipIf(process.platform !== "linux")("the comparison session's configuration directory is in HOME with an access-only login", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-canary-linux-")));
  const before = process.env.HOME;
  try {
    const home = join(root, "home");
    mkdirSync(home);
    process.env.HOME = home;
    const source = join(root, "login.json");
    const login = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" } });
    writeFileSync(source, login, { mode: 0o600 });
    const plant = plantSessionCanary("claude", undefined, source);
    const directory = plant.env.CLAUDE_CONFIG_DIR!;
    try {
      plant.beforeControl!();
      expect(dirname(directory)).toBe(home);
      const copy = readFileSync(join(directory, ".credentials.json"), "utf8");
      expect(JSON.parse(copy)).toEqual({ claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "" } });
      expect(statSync(directory).mode & 0o077).toBe(0);
      expect(readFileSync(join(directory, "CLAUDE.md"), "utf8")).toContain(plant.marker);
      expect(readFileSync(source, "utf8")).toBe(login);
    } finally { plant.cleanup(); }
    expect(existsSync(directory)).toBe(false);
  } finally {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    rmSync(root, { recursive: true, force: true });
  }
});

// The sandbox blocks the stand-in's .gemini, so a link there leads nowhere.
test("agy's stand-in home holds the operator's token file itself on Linux", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-canary-linux-")));
  try {
    const source = join(root, "source"), token = join(source, AGY_FILE_TOKEN);
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "synthetic", { mode: 0o600 });
    for (const [platform, link] of [["linux", false], ["darwin", true]] as const) {
      const home = join(root, platform);
      mkdirSync(home);
      linkAgyCheckLogin(home, source, platform);
      const planted = join(home, AGY_FILE_TOKEN);
      expect(lstatSync(planted).isSymbolicLink()).toBe(link);
      expect(statSync(planted).ino).toBe(statSync(token).ino);
    }
    const signedOut = join(root, "signed-out");
    mkdirSync(signedOut);
    linkAgyCheckLogin(signedOut, join(root, "nobody"), "linux");
    expect(existsSync(join(signedOut, AGY_FILE_TOKEN))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the Kimi check's stand-in home is granted the operator's login on Linux", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-canary-linux-")));
  try {
    const real = join(root, ".kimi-code");
    const brand = join(real, ".codemux-canary/run-1/operator/.kimi-code");
    mkdirSync(brand, { recursive: true });
    for (const name of ["credentials", "oauth"]) {
      mkdirSync(join(real, name));
      symlinkSync(join(real, name), join(brand, name));
    }
    const environment = { HOME: dirname(brand) };
    expect(kimiAccountHomeGrants(environment, brand, [], "linux")).toEqual([join(real, "credentials"), join(real, "oauth")]);
    expect(kimiAccountHomeGrants(environment, brand, [], "darwin")).toEqual([]);
    expect(kimiAccountHomeGrants(environment, real, [], "linux")).toEqual([]);
    // A store that was replaced by a link is not granted.
    rmSync(join(real, "oauth"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(real, "oauth"));
    expect(kimiAccountHomeGrants(environment, brand, [], "linux")).toEqual([join(real, "credentials")]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Both live sessions answered NONE: the request listed "- private-canary"
// without its description, which holds the code word.
test("the Claude caller home leaves room for its skill's description", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-canary-linux-")));
  try {
    for (const [agent, planted] of [["claude", true], ["zai", true], ["codex", false]] as const) {
      const plant = plantHarnessHomeCanary(agent, undefined, { HOME: root, ZAI_API_KEY: "synthetic" }, root);
      try {
        const settings = join(plant.home, "settings.json");
        expect(existsSync(settings)).toBe(planted);
        if (planted) expect(JSON.parse(readFileSync(settings, "utf8")).skillListingBudgetFraction).toBeGreaterThan(0.01);
      } finally { plant.cleanup(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
