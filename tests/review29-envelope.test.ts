// Review 29, the two items from the merged lanes: the `--result-json`
// envelope is redacted like the `--events-out` files, on every harness, and
// the events path is refused against the writable grants of the launch's
// own scode command.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { EventsRecorder, NATIVE_SUFFIX, writableGrantOver, writableSandboxGrants } from "../src/events-out.js";
import { eventsSink, redactedEnvelope, refuseEventsInsideGrants, settleEnvelope } from "../src/launch/events-out.js";
import type { RunContext } from "../src/run-context.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";
import { AGENT_IDS, type AgentId, type RunResult } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";
import { launchWithEvents } from "./helpers/events-out-launch.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review29-envelope-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };

const SECRET = "synthetic-key-with-a-\"quote\"-and-ünïcode";
const VARIABLE = "CODEMUX_REVIEW29_API_KEY";
const fixture = (agent: AgentId): string => agent === "claude"
  ? join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson")
  : join(import.meta.dir, "fixtures/events-out", `${agent}.native`);

/** Every string of a JSON value, keys left out. */
function strings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, into);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) strings(item, into);
  return into;
}

describe("the --result-json envelope carries no secret of the run", () => {
  const result = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0 } as RunResult);

  test("a secret is removed in its plain and its JSON-escaped spelling, and the envelope stays JSON", () => {
    const context = { envelopeRedactor: secretRedactor([SECRET]) } as RunContext;
    const envelope = `${JSON.stringify({ result: `the key is ${SECRET}.`, nested: { list: [SECRET] }, codemux: { answer: SECRET } })}\n`;
    expect(envelope).not.toContain(SECRET);
    const clean = redactedEnvelope(result(envelope), { agent: "claude", prompt: "x", resultJson: true }, context).stdout;
    const parsed = JSON.parse(clean) as { result: string; nested: { list: string[] }; codemux: { answer: string } };
    expect(strings(parsed).join("\n")).not.toContain(SECRET);
    expect(parsed.result).toBe(`the key is ${REDACTED_SECRET}.`);
    expect(parsed.nested.list).toEqual([REDACTED_SECRET]);
    expect(parsed.codemux.answer).toBe(REDACTED_SECRET);
    // Without --result-json stdout is the harness's own output, unchanged.
    expect(redactedEnvelope(result(envelope), { agent: "claude", prompt: "x" }, context).stdout).toBe(envelope);
    // An envelope without a secret is the same object.
    const untouched = result('{"result":"ok"}\n');
    expect(redactedEnvelope(untouched, { agent: "claude", prompt: "x", resultJson: true }, context)).toBe(untouched);
  });

  test("the launch's sink step gives every harness the redactor, with or without --events-out, and settleEnvelope applies it", () => {
    const previous = process.env[VARIABLE];
    process.env[VARIABLE] = SECRET;
    try {
      for (const agent of AGENT_IDS) {
        const context: RunContext = {};
        const request = { agent, prompt: "x", resultJson: true };
        eventsSink(getAdapter(agent, { PATH: "" }), request, context);
        expect(context.envelopeRedactor?.active).toBe(true);
        const settled = settleEnvelope(result(`${JSON.stringify({ result: SECRET })}\n`), "default", request, Date.now(), context);
        expect(strings(JSON.parse(settled.stdout)).join("\n")).not.toContain(SECRET);
        expect(settled.stdout).toContain(REDACTED_SECRET);
        // A preview launch runs nothing and has no envelope to redact.
        const preview: RunContext = {};
        eventsSink(getAdapter(agent, { PATH: "" }), request, preview, true);
        expect(preview.envelopeRedactor).toBeUndefined();
      }
    } finally {
      if (previous === undefined) delete process.env[VARIABLE]; else process.env[VARIABLE] = previous;
    }
  });

  for (const agent of AGENT_IDS) {
    test(`${agent}: a launch's envelope does not repeat a credential variable's value`, async () => {
      const plain = await launchWithEvents(agent, fixture(agent), { resultJson: true, events: false });
      let secret: string;
      try {
        expect(plain.thrown).toBeNull();
        // The longest string the envelope holds stands in for a key the harness printed.
        secret = strings(JSON.parse(plain.result!.stdout)).sort((left, right) => right.length - left.length)[0] ?? "";
      } finally { plain.cleanup(); }
      // A value under eight characters is not taken for a secret (runSecrets). Only the Cline fixture's
      // envelope holds no longer string; the sink-step test above covers Cline with a full-length one.
      if (secret.length < 8) { expect(agent).toBe("cline"); return; }
      const previous = process.env[VARIABLE];
      process.env[VARIABLE] = secret;
      try {
        for (const events of [false, true]) {
          const launch = await launchWithEvents(agent, fixture(agent), { resultJson: true, events });
          try {
            expect(launch.thrown).toBeNull();
            const envelope = JSON.parse(launch.result!.stdout);
            expect(strings(envelope).some((value) => value.includes(secret))).toBe(false);
            expect(launch.result!.stdout).toContain(REDACTED_SECRET);
          } finally { launch.cleanup(); }
        }
      } finally {
        if (previous === undefined) delete process.env[VARIABLE]; else process.env[VARIABLE] = previous;
      }
    }, 30_000);
  }
});

describe("--events-out is refused inside a writable grant of the launch's scode command", () => {
  test("the writable grants are read from scode's own options, not from the harness's arguments", () => {
    const command = ["scode", "--no-credential-sync", "-C", "/work", "--trust", "standard", "--rw", "--block", "/blocked",
      "--allow", "/state", "--allow-ro", "/read-only", "--allow-staged", "/login/credentials.json", "--", "harness", "--allow", "/not-a-grant"];
    expect(writableSandboxGrants(command)).toEqual([{ path: "/work", staged: false }, { path: "/state", staged: false },
      { path: "/login/credentials.json", staged: true }]);
    // A read-only launch does not grant its working directory for writing.
    expect(writableSandboxGrants(["scode", "-C", "/work", "--ro", "--", "harness"])).toEqual([]);
  });

  test("a path inside a grant, through a link, at a staged name, or whose .native sibling is granted is found", () => {
    const state = dir(join(root, "state")), out = dir(join(root, "out")), login = dir(join(root, "login"));
    symlinkSync(state, join(root, "state-link"));
    dir(join(state, "deep"));
    const command = ["scode", "-C", dir(join(root, "work")), "--ro", "--allow", state, "--allow-staged", join(login, "credentials.json"),
      "--allow", join(out, `granted.jsonl${NATIVE_SUFFIX}`), "--allow-ro", out, "--", "harness"];
    expect(writableGrantOver(join(state, "events.jsonl"), command)).toBe(state);
    expect(writableGrantOver(join(state, "deep", "events.jsonl"), command)).toBe(state);
    expect(writableGrantOver(join(root, "state-link", "events.jsonl"), command)).toBe(state);
    expect(writableGrantOver(join(login, "credentials.json.tmp.0a1b2c3d"), command)).toBe(join(login, "credentials.json"));
    expect(writableGrantOver(join(out, "granted.jsonl"), command)).toBe(join(out, `granted.jsonl${NATIVE_SUFFIX}`));
    // Outside every writable grant, also inside a read-only one, and beside a name that only starts like a grant.
    expect(writableGrantOver(join(out, "events.jsonl"), command)).toBeNull();
    expect(writableGrantOver(join(login, "other.jsonl"), command)).toBeNull();
    expect(writableGrantOver(join(root, "work", "events.jsonl"), command)).toBeNull();
    dir(join(root, "state-2"));
    expect(writableGrantOver(join(root, "state-2", "events.jsonl"), command)).toBeNull();
  });

  test("the command codemux builds for a launch is the one read: a harness state directory outside the home's dot-directories", () => {
    const state = dir(join(root, "harness-state")), work = dir(join(root, "built-work")), out = dir(join(root, "built-out"));
    const command = buildScodeCommand(["/bin/echo", "x"], work, "medium", { harnessStateDirs: [state] }, "scode", { HOME: join(root, "home"), PATH: "" });
    expect(writableGrantOver(join(state, "events.jsonl"), command)).toBe(state);
    expect(writableGrantOver(join(out, "events.jsonl"), command)).toBeNull();
  });

  test("a launch whose events files are inside a grant is refused before the spawn, and the two files are removed", () => {
    const state = dir(join(root, "refused-state")), out = dir(join(root, "refused-out"));
    const command = ["scode", "--strict", "--ro", "--allow", state, "--", "harness"];
    const inside = join(state, "events.jsonl");
    const context: RunContext = { eventsRecorder: new EventsRecorder(inside, "claude") };
    expect(existsSync(inside) && existsSync(inside + NATIVE_SUFFIX)).toBe(true);
    let thrown: unknown;
    try { refuseEventsInsideGrants(context, command); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toBe(`--events-out: ${inside} is inside ${state}, which this launch's sandbox lets the harness write; name a path outside it`);
    expect(existsSync(inside) || existsSync(inside + NATIVE_SUFFIX)).toBe(false);
    expect(context.eventsRecorder).toBeUndefined();
    // Outside the grants the launch goes on and the files stay.
    const outside = join(out, "events.jsonl");
    const kept: RunContext = { eventsRecorder: new EventsRecorder(outside, "claude") };
    refuseEventsInsideGrants(kept, command);
    expect(kept.eventsRecorder).toBeDefined();
    expect(existsSync(outside)).toBe(true);
    kept.eventsRecorder!.close();
    // A launch without --events-out has nothing to refuse.
    refuseEventsInsideGrants({}, command);
  });
});
