/** Review a34 (the correctness reviewer's finding 4): when a secret is
 * registered while a redacted stream holds bytes back, the run redactor
 * ended its old reader. Ending decides the held bytes as the last ones, so
 * a held shorter secret was replaced and the rest of a longer secret, in
 * the next chunk, went on unmasked. The old reader now hands its held
 * bytes over as they arrived. */
import { afterEach, expect, test } from "bun:test";
import { registerRunSecret, resetRunSecretsForTests, runSecretRedactor } from "../src/run-secrets.js";
import { REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";

afterEach(() => resetRunSecretsForTests());

test("review a34: a secret registered mid-stream does not cut a longer secret that spans two chunks", () => {
  resetRunSecretsForTests();
  registerRunSecret("abcdefgh", "abcdefghijkl");
  const pieces = runSecretRedactor().pieces();
  const first = pieces.push(Buffer.from("x abcdefgh"));
  expect(first.toString()).toBe("x ");
  registerRunSecret("another-secret-value");
  const out = Buffer.concat([first, pieces.push(Buffer.from("ijkl y")), pieces.end()]).toString();
  expect(out).toBe(`x ${REDACTED_SECRET} y`);
  expect(out).not.toContain("ijkl");
});

test("review a34: release returns the held bytes unread and leaves the reader empty", () => {
  const pieces = secretRedactor(["abcdefgh"]).pieces();
  expect(pieces.push(Buffer.from("say abcd")).toString()).toBe("say ");
  expect(pieces.pending).toBe(4);
  expect(pieces.release().toString()).toBe("abcd");
  expect(pieces.pending).toBe(0);
  expect(pieces.end().length).toBe(0);
  expect(secretRedactor([]).pieces().release().length).toBe(0);
});
