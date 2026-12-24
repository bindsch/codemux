/**
 * Review a33 (security 2): the redaction registered only the harness
 * credential names, so the value of `AWS_SECRET_ACCESS_KEY` or `HF_TOKEN`
 * passed to a child was written unredacted. `isSecretEnvName` is the wide
 * rule for redaction; `isCredentialEnvName` stays the narrow rule for what
 * a sandbox keeps. The write guard of security 3 is tested in
 * tests/review33-split-writes.test.ts.
 */
import { afterEach, expect, test } from "bun:test";
import { isCredentialEnvName, isSecretEnvName } from "../src/credential-env-names.js";
import { GUARDED_WRITE_HOLD_MS, registerChildEnvironment, registeredRunSecrets, resetRunSecretsForTests } from "../src/run-secrets.js";
import { withKeepEnvExemption } from "../src/sandbox.js";

afterEach(() => resetRunSecretsForTests());

const WIDE_ONLY = ["AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "HF_TOKEN", "AZURE_OPENAI_AD_TOKEN", "NPM_TOKEN", "CLIENT_SECRET",
  "DB_PASSWORD", "PGPASSWORD", "SSH_PRIVATE_KEY", "STRIPE_SECRET_KEY", "OPENAI_APIKEY", "npm_config_token"];
const NOT_SECRETS = ["PATH", "OPENAI_BASE_URL", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "GITHUB_TOKEN_FILE", "AWS_ACCESS_KEY_ID", "KEY", "TOKENIZERS_PARALLELISM"];

test("the value of a common secret variable is registered for redaction, and the sandbox rule stays narrow", () => {
  for (const name of WIDE_ONLY) {
    expect(isSecretEnvName(name), name).toBe(true);
    expect(isCredentialEnvName(name), name).toBe(false);
  }
  for (const name of ["OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CURSOR_AUTH_TOKEN"]) {
    expect(isSecretEnvName(name), name).toBe(true);
    expect(isCredentialEnvName(name), name).toBe(true);
  }
  for (const name of NOT_SECRETS) expect(isSecretEnvName(name), name).toBe(false);
  registerChildEnvironment({ PATH: "/usr/bin:/bin", AWS_SECRET_ACCESS_KEY: "aws-secret-value-1", HF_TOKEN: "hf_token_value_22", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE0000" });
  expect(registeredRunSecrets().sort()).toEqual(["aws-secret-value-1", "hf_token_value_22"]);
  // A scrubbing sandbox does not require --keep-env for a name the harness does not authenticate with.
  expect(withKeepEnvExemption({ scrubEnv: true }, { HF_TOKEN: "hf_token_value_22" }, false).keepEnvRequired).toBe(false);
  expect(withKeepEnvExemption({ scrubEnv: true }, { OPENAI_API_KEY: "sk-12345678" }, false).keepEnvRequired).toBe(true);
});

test("the hold time of the write guard is the documented 100 ms", () => {
  expect(GUARDED_WRITE_HOLD_MS).toBe(100);
});
