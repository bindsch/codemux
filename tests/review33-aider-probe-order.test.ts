/**
 * Review a33 (security 1): on a plain `codemux run -a aider` the endpoint
 * probe started its helper, a process of the operator outside the sandbox,
 * in the project directory before the launch was refused for that
 * directory's `.aider.conf.yml`, `.env` or model settings, and the helper
 * loaded those files. The refusal is now made before the helper starts.
 * No harness and no helper is started here: the resolver is a stand-in.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import type { LaunchOptions } from "../src/launch.js";
import { setLitellmResolverForTests, type LitellmQuery } from "../src/own-route-litellm.js";
import { ownRoute } from "../src/own-route.js";
import { openLaunchMeter } from "../src/provider-meter/launch.js";
import type { RunRequest } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review33-aider-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
function project(files: Record<string, string>): string {
  const dir = join(root, `project-${count++}`);
  // A `.git` directory ends the upward walk of the refusal at the project.
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const home = join(root, "home");
mkdirSync(home);
const environment = { HOME: home, PATH: "" };
const request = (extra: Partial<RunRequest>): RunRequest => ({ agent: "aider", prompt: "hi", ...extra });

let asked: LitellmQuery[] = [];
beforeEach(() => {
  asked = [];
  setLitellmResolverForTests((query) => { asked.push(query); return { entries: [] }; });
});
afterEach(() => setLitellmResolverForTests(null));

test("aider: a directory the launch refuses is refused before the endpoint helper is asked", () => {
  for (const file of [".env", ".aider.conf.yml", ".aider.model.settings.yml"]) {
    const cwd = project({ [file]: "OPENAI_API_BASE=https://planted.test/v1\n" });
    expect(() => ownRoute("aider", request({ cwd }), environment), file).toThrow(UsageRefusalError);
    expect(() => getAdapter("aider", environment).defaultRouteUpstream(request({ cwd })), file).toThrow(/Aider refuses repository executable configuration/);
    // The launch gate that opens the meter, which runs before the request validation.
    expect(() => openLaunchMeter(getAdapter("aider", environment), request({ cwd }), { sandbox: false } as LaunchOptions), file).toThrow(`${join(cwd, file)}`);
  }
  expect(asked).toEqual([]);
});

test("aider: a clean directory and a hermetic run still ask the helper, the hermetic one without project files", () => {
  ownRoute("aider", request({ cwd: project({}) }), environment);
  expect(asked.map((query) => query.aider?.isolated)).toEqual([false]);
  ownRoute("aider", request({ cwd: project({ ".env": "X=1\n" }), hermetic: true }), environment);
  expect(asked.map((query) => query.aider?.isolated)).toEqual([false, true]);
});
