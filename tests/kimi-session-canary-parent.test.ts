// The hermetic session check ran its sessions with HOME at a stand-in under
// the real brand home. On macOS scode blocks the account home when HOME
// names another directory, so the stand-in and the session's private home
// inside it were blocked: `EPERM: operation not permitted, mkdir
// '<private home>/.kimi-code'` (live gate, 2026-12-24).
import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { kimiSessionCanaryParent, plantKimiCanary } from "../src/kimi-isolation-probe.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("macOS plants the session stand-in under the temp root, Linux under the brand home", () => {
  expect(kimiSessionCanaryParent("darwin", "/temp-root")).toBe("/temp-root");
  // scode mounts a fresh /tmp on Linux, which would hide a home planted there.
  expect(kimiSessionCanaryParent("linux", "/temp-root")).toBeUndefined();
});

test("a stand-in with a scratch parent lies outside the operator's brand home and links its login", () => {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-canary-parent-")));
  roots.push(root);
  const home = join(root, "account"), parent = join(root, "temp");
  const brand = join(home, ".kimi-code");
  mkdirSync(join(brand, "credentials"), { recursive: true, mode: 0o700 });
  mkdirSync(parent, { mode: 0o700 });
  const planted = plantKimiCanary({ HOME: home }, parent);
  try {
    expect(planted.operatorHome.startsWith(`${parent}/`)).toBe(true);
    expect(planted.operatorHome.startsWith(`${brand}/`)).toBe(false);
    expect(existsSync(join(brand, ".codemux-canary"))).toBe(false);
    expect(lstatSync(join(planted.brandHome, "credentials")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(planted.brandHome, "credentials"))).toBe(join(brand, "credentials"));
    expect(readFileSync(join(planted.brandHome, "AGENTS.md"), "utf8")).toContain(planted.marker);
  } finally {
    planted.cleanup();
  }
  expect(existsSync(planted.operatorHome)).toBe(false);
});

test("without a scratch parent the stand-in stays under the brand home", () => {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-canary-parent-")));
  roots.push(root);
  const brand = join(root, "account", ".kimi-code");
  mkdirSync(join(brand, "credentials"), { recursive: true, mode: 0o700 });
  const planted = plantKimiCanary({ HOME: join(root, "account") });
  try {
    expect(planted.operatorHome.startsWith(`${join(brand, ".codemux-canary")}/`)).toBe(true);
  } finally {
    planted.cleanup();
  }
});

test("a temp directory inside the account home is refused with the reason", () => {
  expect(() => kimiSessionCanaryParent("darwin", "/account/tmp", "/account")).toThrow(/outside the account home/);
  expect(() => kimiSessionCanaryParent("darwin", "/account", "/account")).toThrow(/outside the account home/);
  expect(kimiSessionCanaryParent("darwin", "/accounting/tmp", "/account")).toBe("/accounting/tmp");
  expect(kimiSessionCanaryParent("linux", "/account/tmp", "/account")).toBeUndefined();
});
