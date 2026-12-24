/**
 * Review 26, the contract findings: reference text that named a refusal
 * or a requirement the code no longer has, and a changelog block that was
 * there twice with two versions of one entry.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OWN_CONFIG_ROUTE_AGENTS } from "../src/provider-meter/route.js";

const read = (path: string): string => readFileSync(join(import.meta.dir, "..", path), "utf8");
/** Text with every run of whitespace as one space, so a wrapped sentence matches. */
const flat = (path: string): string => read(path).replace(/\s+/g, " ");

describe("contracts 1: the spend limit without an override", () => {
  test("the reference names no refusal for the own-configuration meter agents", () => {
    expect([...OWN_CONFIG_ROUTE_AGENTS].sort()).toEqual(["aider", "droid", "gemini", "goose", "openhands", "qwen"]);
    for (const path of ["docs/cli.md", "docs/harnesses.md"]) {
      const text = flat(path);
      // The sentence lists the harnesses that refuse with no configuration
      // (tests/review18-budget-own-login-docs.test.ts). Where it names one
      // of the three, the same sentence must state their exception.
      const refusals = [...text.matchAll(/Without an override ([^.]*?) refuse the flag[^.]*\./g)];
      expect(refusals.length, path).toBeGreaterThan(0);
      for (const refusal of refusals) {
        if (!/Aider|Goose|OpenHands/.test(refusal[1]!)) continue;
        expect(refusal[0], path).toContain(
          "with one exception: Aider, Goose, and OpenHands keep it without an override where their own configuration names an endpoint the meter can read");
      }
    }
  });
});

describe("contracts 2: hermetic Goose and OpenHands", () => {
  test("no reference says they require a provider override without naming stored settings", () => {
    const table = read("docs/harnesses.md").split("\n").filter((line) => /^\| (goose|openhands) \| yes \| all four/.test(line));
    expect(table.length).toBe(2);
    for (const row of table) expect(row).toContain("requires a provider override or stored settings");
    const sessions = flat("docs/sessions.md");
    for (const agent of ["goose", "openhands"]) {
      const bullet = sessions.slice(sessions.indexOf(`- **${agent}** keeps`));
      const entry = bullet.slice(0, bullet.indexOf(" - **", 5));
      expect(entry, agent).toContain("requires the provider override or stored settings (exit 64 with neither)");
      expect(entry, agent).not.toContain("exit 64 without it");
    }
  });
});

describe("contracts 3: the changelog", () => {
  test("no entry is there twice, and the OpenCode context limit has one version", () => {
    const entries = read("CHANGELOG.md").split("\n").filter((line) => /^\s*- /.test(line) && line.length > 160);
    const twice = entries.filter((line, index) => entries.indexOf(line) !== index);
    expect(twice).toEqual([]);
    const opencode = entries.filter((line) => line.startsWith("- OpenCode provider override: one token limit can be set without the other."));
    expect(opencode.length).toBe(1);
    expect(opencode[0]).toContain("codemux writes an output limit of a quarter of it");
    expect(opencode[0]).not.toContain("a lower one is refused");
  });
});

describe("contracts 4: the Qwen session home", () => {
  test("each statement that Qwen keeps no session-keyed home names the strict and project-settings exception", () => {
    for (const path of ["docs/architecture.md", "docs/sessions.md"]) {
      const text = flat(path);
      const claims = [...text.matchAll(/keeps no session-keyed home/g)];
      expect(claims.length, path).toBeGreaterThan(0);
      for (const claim of claims) {
        const after = text.slice(claim.index, claim.index + 600);
        expect(after, path).toContain("--sandbox-strict");
        expect(after, path).toContain("--experiment-project-settings");
        expect(after, path).toContain("strict-sessions/<id>");
      }
    }
  });
});
