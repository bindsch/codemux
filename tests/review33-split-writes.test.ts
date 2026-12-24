/**
 * Review a33 (security 3): the stderr and session-output guard redacted
 * each write on its own, so a registered secret split across two writes
 * passed. The guard keeps state between writes, and writes what it kept
 * after a short time or at exit.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

/** GUARDED_WRITE_HOLD_MS of src/run-secrets.ts; tests/review33-secrets.test.ts checks the value. */
const GUARDED_WRITE_HOLD_MS = 100;

const moduleUnderTest = JSON.stringify(join(import.meta.dir, "../src/run-secrets.ts"));
const SECRET = "split-secret-0123456789";
const child = (body: string) => Bun.spawn([process.execPath, "-e", `
  import { guardSessionOutput, guardStderr, registerRunSecret } from ${moduleUnderTest};
  guardStderr();
  guardSessionOutput();
  registerRunSecret(${JSON.stringify(SECRET)});
  ${body}
`], { stdout: "pipe", stderr: "pipe" });

test("a registered secret split across two writes to stderr or stdout is removed", async () => {
  const proc = child(`
    process.stderr.write("first split-secret-");
    process.stderr.write("0123456789 after\\n");
    process.stderr.write(Buffer.from("bytes split-sec"));
    process.stderr.write(Buffer.from("ret-0123456789 after\\n"));
    process.stdout.write('{"output":"split-secret-01234');
    process.stdout.write('56789"}\\n');
  `);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(0);
  expect(stderr).toBe("first [codemux: provider key removed] after\nbytes [codemux: provider key removed] after\n");
  expect(stdout).toBe('{"output":"[codemux: provider key removed]"}\n');
});

test("what the guard keeps back is written at exit, also through process.exit", async () => {
  const proc = child(`
    process.stderr.write("the line ends like a secret: split-sec");
    process.stdout.write("tail split-secret-01");
    process.exit(3);
  `);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(3);
  expect(stderr).toBe("the line ends like a secret: split-sec");
  expect(stdout).toBe("tail split-secret-01");
});

test("a prompt that ends like the start of a secret is written after the hold time, not at the next write", async () => {
  const proc = child(`
    process.stderr.write("continue? split-sec");
    await Bun.sleep(${GUARDED_WRITE_HOLD_MS * 30});
    process.stderr.write("\\nEND\\n");
  `);
  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let seen = "";
  let promptAt = 0;
  let endAt = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
    if (promptAt === 0 && seen.includes("split-sec")) promptAt = performance.now();
    if (endAt === 0 && seen.includes("END")) endAt = performance.now();
  }
  expect(await proc.exited).toBe(0);
  expect(seen).toBe("continue? split-sec\nEND\n");
  // The prompt arrived well before the next write, which came 30 hold times later.
  expect(endAt - promptAt).toBeGreaterThan(GUARDED_WRITE_HOLD_MS * 15);
});
