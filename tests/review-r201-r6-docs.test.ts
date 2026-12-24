import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("Agy's none is explained as codemux's own carrier or an omitted effort flag, never as a refusal", () => {
  for (const path of ["docs/harnesses.md", "src/parity/reasons-agy-route.ts"]) {
    expect(read(path)).not.toContain("an explicit none request is refused");
  }
  // Since 2026-12-13 the provider meter turns thinking off where it can; elsewhere no effort setting is sent.
  expect(read("src/parity/reasons-agy-route.ts")).toContain("codemux sends no effort setting, as it did before");
  expect(read("docs/harnesses.md")).toContain("Antigravity has no off switch of its own");
});

test("release checklist distinguishes synthetic layout checks from formula installation", () => {
  expect(read("docs/RELEASE-GATE.md")).toContain("CI does not install the codemux formula");
  expect(read(".github/workflows/ci.yml")).not.toContain("brew install bindsch/tap/codemux");
});

test("Codex catalog version mismatch is a recorded warning", () => {
  const text = read("docs/experiment-codex-catalog.md");
  expect(text).not.toContain("a `client_version` matching the detected Codex version");
  expect(text).toContain("catalog_client_version_mismatch");
  expect(text).toContain("warning");
});
