import { expect, test } from "bun:test";
import { assertSessionOptionsSupported } from "../src/session/cli-policy.js";
import { UsageRefusalError } from "../src/validation.js";

test("session options without run-only limits remain supported", () => {
  expect(() => assertSessionOptionsSupported({})).not.toThrow();
  expect(() => assertSessionOptionsSupported({ sandbox: true, final: true })).not.toThrow();
});

test.each([
  { sandboxAccount: "ledger.jsonl" },
  { sandboxAccountId: "call-1" },
])("sessions refuse each accounting option before launch: %j", (options) => {
  expect(() => assertSessionOptionsSupported(options)).toThrow(UsageRefusalError);
  expect(() => assertSessionOptionsSupported(options)).toThrow(
    "--sandbox-account and --sandbox-account-id are not supported for sessions"
  );
});

test("a spend limit is not refused here: the session's meter keeps it or refuses it per harness (tests/session-meter.test.ts)", () => {
  expect(() => assertSessionOptionsSupported({ sandbox: true, final: true })).not.toThrow();
});
