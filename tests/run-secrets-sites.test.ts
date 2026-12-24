/**
 * Structure checks for src/run-secrets.ts: a new place where codemux gives
 * a child a secret must make the secret known to the redactor.
 *
 *  1. Every spawn goes through src/guarded-spawn.ts
 *     (tests/guarded-spawn-scan.test.ts), which registers the credential
 *     variables of the child's environment. So a credential-like variable
 *     name that appears in src/ must be one `isSecretEnvName` accepts (the
 *     wide rule the registration uses; it covers every ending scanned here),
 *     or be listed below with the reason it carries no secret to a child.
 *  2. A file that makes a random secret or reads a login token must
 *     register it, or be listed below with the reason.
 *  3. The command line entry installs the stderr and session-output guards.
 */
import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isSecretEnvName } from "../src/credential-env-names.js";

const root = join(import.meta.dir, "..");
const sources = [...new Glob("src/**/*.ts").scanSync(root)].sort().map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));

/** Names with a credential-like ending that are not variables codemux gives a child with a secret in them. */
const NOT_CHILD_SECRETS: Readonly<Record<string, string>> = {
  REDACTED_SECRET: "a constant of the redactor: the replacement text",
  AGY_FILE_TOKEN: "a constant: the relative path of agy's token file",
  QWEN_ACCESS_ONLY_REFRESH_TOKEN: "a constant: the fixed placeholder written in place of the refresh token",
  INITIAL_BYTES_PER_TOKEN: "a constant: a size ratio",
  PROMPT_BYTES_PER_TOKEN: "a constant: a size ratio",
  SCODE_VERSION_TOKEN: "a constant: a pattern for scode's version text",
  COPILOT_PROVIDER_BEARER_TOKEN: "a variable codemux removes from the child's environment (copilotProviderOmissions)",
  COPILOT_PROVIDER_GHES_TOKEN: "a variable codemux removes from the child's environment (copilotProviderOmissions)",
  CODEX_OAUTH_TOKEN: "a variable `codemux complete` refuses; it starts no harness",
};

/** Files that make or read a secret-like value and give no child a secret through it. */
const NOT_GIVEN_TO_A_CHILD: Readonly<Record<string, string>> = {
  "src/harness-health.ts": "reads whether a login holds tokens, for doctor; keeps no value",
  "src/complete/server.ts": "the broker's token is printed to the caller of `codemux complete`, who must read it",
  "src/provider-meter/proxy.ts": "the meter's gate path is part of the loopback URL the diagnostics name; it ends with the run",
  "src/tool-loop/chat-loop.ts": "the tool loop's gate path, as for the meter",
};

test("every credential-like variable name in src is one the spawn registers, or is listed with a reason", () => {
  const found = new Map<string, string>();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|API_KEY|SECRET|PASSWORD|ACCESS_KEY))\b(?!_)/g)) {
      if (!found.has(match[1]!)) found.set(match[1]!, file);
    }
  }
  expect(found.size).toBeGreaterThan(20);
  const unknown = [...found].filter(([name]) => !isSecretEnvName(name) && !(name in NOT_CHILD_SECRETS))
    .map(([name, file]) => `${name} (${file})`);
  expect(unknown).toEqual([]);
  // A listed name that left the source is removed from the list.
  expect(Object.keys(NOT_CHILD_SECRETS).filter((name) => !found.has(name))).toEqual([]);
});

test("every file that makes a random secret or reads a login token registers it, or is listed with a reason", () => {
  const makers = sources.filter(({ text }) => /randomBytes\((?:16|32)\)|\baccessToken\b|\baccess_token\b/.test(text));
  expect(makers.length).toBeGreaterThan(6);
  const unregistered = makers.filter(({ file, text }) => !/\b(?:registerRunSecret|asRunSecret)\(/.test(text) && !(file in NOT_GIVEN_TO_A_CHILD))
    .map(({ file }) => file);
  expect(unregistered).toEqual([]);
  expect(Object.keys(NOT_GIVEN_TO_A_CHILD).filter((file) => !makers.some((maker) => maker.file === file))).toEqual([]);
});

test("the two registrations that serve every harness, and the output guards, are in place", () => {
  const text = (file: string): string => sources.find((source) => source.file === file)!.text;
  // The spawn functions: one check, called by each of them.
  expect(text("src/guarded-spawn.ts")).toMatch(/function check\([^]*?registerChildEnvironment\(options\?\.env\);\n\}/);
  expect(text("src/guarded-spawn.ts").match(/\bcheck\(args\);/g)).toHaveLength(2);
  // The provider override: its key and its URL's query credentials.
  expect(text("src/provider-override.ts")).toMatch(/registerRunSecret\(apiKey\);\n\s*registerUrlSecrets\(baseUrl\);/);
  // The launch's redactor reads the registered set.
  expect(text("src/launch/events-out.ts")).not.toMatch(/\bsecretRedactor\(/);
  expect(text("src/launch/events-out.ts").match(/runSecretRedactor\(/g)).toHaveLength(2);
  // codemux's own stderr, and a session's stdout.
  expect(text("src/index.ts")).toMatch(/guardStderr\(\);/);
  expect(text("src/index.ts")).toMatch(/action\.name\(\) === "session"\) guardSessionOutput\(\)/);
});
