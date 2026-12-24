/**
 * Review a32 (security): a credential codemux puts only in the child's
 * environment (a hermetic Cursor run's `CURSOR_AUTH_TOKEN`) was unknown to
 * the redactor, so a harness that printed its environment wrote the token
 * to both `--events-out` files and to the `--result-json` envelope. Every
 * secret codemux gives a child is now registered (src/run-secrets.ts) and
 * the launch's redactor reads the registered set on each use.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { cursorPrivateLoginEnv } from "../src/cursor-hermetic.js";
import { NATIVE_SUFFIX } from "../src/events-out.js";
import { spawnSyncGuarded } from "../src/guarded-spawn.js";
import { eventsSink, settleEnvelope } from "../src/launch/events-out.js";
import type { ByteTap } from "../src/process-capture.js";
import { readProviderOverride } from "../src/provider-override.js";
import type { RunContext } from "../src/run-context.js";
import { registeredRunSecrets, registerRunSecret, resetRunSecretsForTests, runSecretRedactor } from "../src/run-secrets.js";
import { REDACTED_SECRET } from "../src/secret-redaction.js";
import { AGENT_IDS, type RunRequest, type RunResult } from "../src/types.js";

const dir = mkdtempSync(join(tmpdir(), "codemux-run-secrets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => resetRunSecretsForTests());

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.injected-login-token.c2lnbmF0dXJl";

describe("a credential that exists only in the child's environment", () => {
  test("is removed from both events files and the envelope, on every harness", () => {
    for (const agent of AGENT_IDS) {
      resetRunSecretsForTests();
      const path = join(dir, `${agent}.jsonl`);
      const request: RunRequest = { agent, prompt: "x", resultJson: true, eventsOut: path };
      const context: RunContext = {};
      const sink = eventsSink(getAdapter(agent, { PATH: "" }), request, context)!;
      // The spawn comes after the sink exists, and is where the child's environment is registered.
      const child = spawnSyncGuarded(["/bin/sh", "-c", "exit 0"], { env: { PATH: "/usr/bin:/bin", CURSOR_AUTH_TOKEN: TOKEN }, stdout: "ignore", stderr: "ignore" });
      expect(child.exitCode, agent).toBe(0);
      const line = `${JSON.stringify({ type: "tool_result", output: `CURSOR_AUTH_TOKEN=${TOKEN}\nPATH=/usr/bin` })}\n`;
      (sink as unknown as ByteTap).tapBytes!(Buffer.from(line, "utf8"));
      const result: RunResult = { stdout: `${JSON.stringify({ result: `it printed ${TOKEN}`, codemux: {} })}\n`, stderr: "", exitCode: 0, success: true };
      const settled = settleEnvelope(result, "default", request, Date.now(), context);
      expect(settled.stdout, agent).not.toContain(TOKEN);
      expect(settled.stdout, agent).toContain(REDACTED_SECRET);
      for (const file of [path, path + NATIVE_SUFFIX]) {
        const written = readFileSync(file, "utf8");
        expect(written, `${agent} ${file}`).not.toContain(TOKEN);
        expect(written, `${agent} ${file}`).toContain(REDACTED_SECRET);
      }
    }
  });

  test("the saved Cursor login token is registered when it is read for a launch", () => {
    const auth = join(dir, "auth.json");
    writeFileSync(auth, JSON.stringify({ accessToken: TOKEN }));
    expect(cursorPrivateLoginEnv(auth, {})).toMatchObject({ CURSOR_AUTH_TOKEN: TOKEN });
    expect(registeredRunSecrets()).toContain(TOKEN);
  });

  test("the provider override's key and the credentials of its URL query are registered where the override is read", () => {
    const override = readProviderOverride("droid", {
      CODEMUX_DROID_PROVIDER_BASE_URL: "https://example.test/v1?sig=query-credential-1234",
      CODEMUX_DROID_PROVIDER_API_KEY: "sk-override-key-12345678",
      CODEMUX_DROID_PROVIDER_MODEL: "some-model",
    });
    expect(override?.apiKey).toBe("sk-override-key-12345678");
    expect(registeredRunSecrets()).toEqual(expect.arrayContaining(["sk-override-key-12345678", "query-credential-1234"]));
  });
});

describe("the launch's redactor", () => {
  test("removes a value registered after it was made, also from a stream already being read", () => {
    const redact = runSecretRedactor(["base-secret-1"]);
    const reader = redact.pieces();
    expect(redact.text("a base-secret-1 b late-secret-22 c")).toBe(`a ${REDACTED_SECRET} b late-secret-22 c`);
    // The reader holds the start of a base secret when the new value is registered.
    const first = reader.push(Buffer.from("x base-sec"));
    registerRunSecret("late-secret-22");
    const rest = Buffer.concat([first, reader.push(Buffer.from("ret-1 y late-sec")), reader.push(Buffer.from("ret-22 z")), reader.end()]).toString("utf8");
    expect(rest).toBe(`x ${REDACTED_SECRET} y ${REDACTED_SECRET} z`);
    expect(redact.text("late-secret-22")).toBe(REDACTED_SECRET);
  });

  test("a value shorter than eight characters is not registered", () => {
    registerRunSecret("none", undefined, 7, "");
    expect(registeredRunSecrets()).toEqual([]);
    expect(runSecretRedactor().active).toBe(false);
  });
});

test("codemux's own stderr lines and a session's event lines carry no registered secret", async () => {
  const script = `
    import { guardSessionOutput, guardStderr, registerRunSecret } from ${JSON.stringify(join(import.meta.dir, "../src/run-secrets.ts"))};
    guardStderr();
    guardSessionOutput();
    console.error("before " + ${JSON.stringify(TOKEN)});
    registerRunSecret(${JSON.stringify(TOKEN)});
    console.error("codemux: the harness said " + ${JSON.stringify(TOKEN)});
    console.warn("warned " + ${JSON.stringify(TOKEN)});
    process.stderr.write("written " + ${JSON.stringify(TOKEN)} + "\\n");
    process.stderr.write(Buffer.from("bytes " + ${JSON.stringify(TOKEN)} + "\\n"));
    process.stdout.write(JSON.stringify({ type: "tool_result", output: "CURSOR_AUTH_TOKEN=" + ${JSON.stringify(TOKEN)} }) + "\\n");
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(0);
  // Before the registration the value is not known, and is printed.
  expect(stderr.split("\n")[0]).toBe(`before ${TOKEN}`);
  expect(stderr.split("\n").slice(1).join("\n")).not.toContain(TOKEN);
  expect(stderr.match(/provider key removed/g)).toHaveLength(4);
  expect(stdout).not.toContain(TOKEN);
  expect(JSON.parse(stdout)).toEqual({ type: "tool_result", output: `CURSOR_AUTH_TOKEN=${REDACTED_SECRET}` });
});
