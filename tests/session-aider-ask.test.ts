// The permission channel of an aider session (src/session/aider-ask.ts):
// at --auto low the driver reads aider's own confirmations from the
// unterminated end of its stdout and forwards them to the caller. The
// output shapes are aider 0.86.2's with --no-fancy-input, recorded live on
// 2026-12-24 (scratch/parity/review26/perm2/evidence/task3-aider).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiderAsk, aiderSessionAsks, parseAiderPrompt } from "../src/session/aider-ask.js";
import { AiderSessionDriver } from "../src/session/aider-driver.js";
import { aiderSessionCapabilities, aiderSessionHistoryPath, buildAiderSessionCommand } from "../src/session/aider-session.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

type Event = Record<string, any>;
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "codemux-aider-ask-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const tick = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const CREATE = "Create new file? (Y)es/(N)o [Yes]: ";
const EDIT = "Allow edits to file that has not been added to the chat? (Y)es/(N)o [Yes]: ";
const SHELL = "Run shell command? (Y)es/(N)o/(S)kip all/(D)on't ask again [Yes]: ";
const URL_Q = "Add URL to the chat? (Y)es/(N)o/(A)ll/(S)kip all/(D)on't ask again [Yes]: ";
const FILE_Q = "Add file to the chat? (Y)es/(N)o/(D)on't ask again [Yes]: ";
/** A turn's output up to a question: the reply, the token line, then confirm_ask's layout (an empty line, the subject). */
const before = (subject: string): string => `I will create the file.\n\nalpha.txt\n\n alpha\n\nTokens: 853 sent, 29 received.\n\n${subject}\n`;

describe("reading a question of aider's", () => {
  test("the known questions carry their kind, tool and subject; every other yes/no question is `other`; other text is no question", () => {
    expect(parseAiderPrompt(CREATE, ["alpha.txt"], true)).toEqual({ kind: "write", tool: "write", input: { path: "alpha.txt", question: "Create new file?" } });
    expect(parseAiderPrompt(EDIT, ["src/a.ts   "], true)).toEqual({ kind: "write", tool: "edit", input: { path: "src/a.ts", question: "Allow edits to file that has not been added to the chat?" } });
    // A subject of several lines is padded to one width by confirm_ask.
    expect(parseAiderPrompt(SHELL.replace("command?", "commands?"), ["printf a > a.txt", "ls              "], true))
      .toEqual({ kind: "execute", tool: "shell", input: { command: "printf a > a.txt\nls", question: "Run shell commands?" } });
    expect(parseAiderPrompt(SHELL, ["ls"], true)).toMatchObject({ kind: "execute", tool: "shell" });
    expect(parseAiderPrompt(URL_Q, ["https://example.invalid/x"], true)).toEqual({ kind: "network", tool: "fetch", input: { url: "https://example.invalid/x", question: "Add URL to the chat?" } });
    expect(parseAiderPrompt(FILE_Q, ["README.md"], true)).toMatchObject({ kind: "read", tool: "read", input: { path: "README.md" } });
    for (const other of ["Attempt to fix lint errors? (Y)es/(N)o [Yes]: ", "Add command output to the chat? (Y)es/(N)o/(D)on't ask again [Yes]: ", "Run pip install? (Y)es/(N)o [Yes]: ",
      "Try to proceed anyway? (Y)es/(N)o [No]: ", "Add .aider* to .gitignore (recommended)? (Y)es/(N)o [Yes]: ", "Open documentation url for more info? (Y)es/(N)o/(D)on't ask again [Yes]: "]) {
      expect(parseAiderPrompt(other, [], false), other).toEqual({ kind: "other" });
    }
    // The crash report's question has its own format (aider/report.py), recorded live in a read-only session.
    expect(parseAiderPrompt("Open a GitHub Issue pre-filled with the above error in your browser? (Y/n) ", ["Please consider reporting this bug to help improve aider!"], true)).toEqual({ kind: "other" });
    // A yes/no question whose text aider 0.86.2 does not have is not answered: text before the question makes it one.
    expect(parseAiderPrompt("Delete the repository? (Y)es/(N)o [Yes]: ", [], true)).toEqual({ kind: "unknown", question: "Delete the repository?" });
    expect(parseAiderPrompt("> " + CREATE, ["alpha.txt"], true)).toEqual({ kind: "unknown", question: "> Create new file?" });
    // A known question without confirm_ask's layout before it (an empty line, then the subject) names nothing to ask about.
    expect(parseAiderPrompt(CREATE, [], true)).toEqual({ kind: "unknown", question: "Create new file?" });
    expect(parseAiderPrompt(CREATE, ["Tokens: 853 sent, 29 received.", "alpha.txt"], false)).toEqual({ kind: "unknown", question: "Create new file?" });
    // Not a question: text before or after it, another default, a missing option list, a terminated line's content.
    for (const text of [CREATE + "y", CREATE.trimEnd(), "Create new file? [Yes]: ", "Create new file? (Y)es/(N)o [Maybe]: ", "Create new file?", "", "Tokens: 853 sent"]) {
      expect(parseAiderPrompt(text, ["alpha.txt"], true), JSON.stringify(text)).toBeNull();
    }
  });

  test("a session asks at --auto low only, without the deny policy or --tools none; such a turn passes --no-fancy-input", () => {
    expect(aiderSessionAsks({ autonomy: "low" })).toBe(true);
    for (const autonomy of ["read-only", "medium", "high"] as const) expect(aiderSessionAsks({ autonomy })).toBe(false);
    expect(aiderSessionAsks({ autonomy: "low", permissionPolicy: "deny" })).toBe(false);
    expect(aiderSessionAsks({ autonomy: "low", tools: "none" })).toBe(false);
    const command = (extra: Record<string, unknown>) => buildAiderSessionCommand({ autonomy: "low", historyPath: "/h/history.md", promptPath: "/h/prompt", ...extra } as never);
    expect(command({})).toContain("--no-fancy-input");
    expect(command({})).not.toContain("--yes-always");
    for (const other of [command({ permissionPolicy: "deny" }), command({ tools: "none" }), command({ autonomy: "medium" }), command({ autonomy: "read-only" })]) expect(other).not.toContain("--no-fancy-input");
    expect(aiderSessionCapabilities().permissions).toBe(true);
  });
});

function reader(options: { open?: boolean } = {}) {
  const lines: string[] = [], events: Event[] = [], acks: [number, boolean, string | undefined][] = [], wrote: string[] = [], fatals: Event[] = [], warnings: string[] = [];
  let seq = 0;
  const cwd = mkdtempSync(join(ROOT, "cwd-"));
  writeFileSync(join(cwd, "README.md"), "probe\n");
  const state = { open: options.open ?? true };
  const ask = new AiderAsk({ cwd, settleMs: 5, permissionTimeoutMs: 80,
    emit: (build) => { events.push(JSON.parse(build(++seq, "s"))); }, ack: (input, ok, reason) => { acks.push([input, ok, reason]); },
    line: (text) => { lines.push(text); }, fatal: (fatal) => { fatals.push(fatal as Event); }, warn: (message) => { warnings.push(message); }, open: () => state.open });
  const child = { writeRaw: (text: string) => { wrote.push(text); return { ok: true }; } };
  const decide = (decision: "allow" | "deny", id = events.filter((event) => event.type === "permission_request").at(-1)!.request_id as string) =>
    ask.decide(7, { type: "permission_decision", request_id: id, decision } as never);
  return { ask, child, lines, events, acks, wrote, fatals, warnings, state, cwd, decide, of: (type: string) => events.filter((event) => event.type === type) };
}

describe("the stdout reader", () => {
  test("a question at the unterminated end of the output asks the caller once; the answer is one line", async () => {
    const r = reader();
    r.ask.attach(r.child);
    r.ask.bytes(bytes(before("alpha.txt") + CREATE));
    expect(r.of("permission_request")).toEqual([]);
    await tick();
    expect(r.of("permission_request")).toHaveLength(1);
    expect(r.of("permission_request")[0]).toMatchObject({ request_id: "permission-1", tool: "write", input: { path: "alpha.txt", question: "Create new file?" }, options: ["allow", "deny"], raw: CREATE });
    // The lines are delivered as the shared reader delivers them (no empty line), and the question as a line of its own.
    expect(r.lines).toEqual(["I will create the file.", "alpha.txt", " alpha", "Tokens: 853 sent, 29 received.", "alpha.txt", CREATE]);
    expect(r.wrote).toEqual([]);
    r.decide("allow");
    await tick();
    expect(r.wrote).toEqual(["y\n"]);
    expect(r.acks).toEqual([[7, true, undefined]]);
    expect(r.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow"]);
    // Aider prints no newline after the answer it read: its next output starts a new line here.
    r.ask.bytes(bytes("Applied edit to alpha.txt\n\nbeta.txt\n" + CREATE));
    await tick();
    r.decide("deny");
    await tick();
    expect(r.wrote).toEqual(["y\n", "n\n"]);
    expect(r.lines.slice(-3)).toEqual(["Applied edit to alpha.txt", "beta.txt", CREATE]);
    await tick();
    expect(r.wrote).toHaveLength(2);
  });

  test("a read inside the working directory is answered yes without a request; outside it the caller is asked; housekeeping questions get no", async () => {
    const r = reader();
    r.ask.attach(r.child);
    r.ask.bytes(bytes(`reply\n\nREADME.md\n${FILE_Q}`));
    await tick();
    expect(r.wrote).toEqual(["y\n"]);
    r.ask.bytes(bytes(`\n/etc/hostname\n${FILE_Q}`));
    await tick();
    expect(r.of("permission_request").map((event) => [event.tool, event.input.path])).toEqual([["read", "/etc/hostname"]]);
    r.decide("deny");
    await tick();
    r.ask.bytes(bytes("Attempt to fix lint errors? (Y)es/(N)o [Yes]: "));
    await tick();
    r.ask.bytes(bytes(`\nhttps://example.invalid/x\n${URL_Q}`));
    await tick();
    expect(r.of("permission_request").map((event) => event.tool)).toEqual(["read", "fetch"]);
    r.decide("allow");
    await tick();
    r.ask.bytes(bytes(`\nprintf alpha > alpha.txt\n${SHELL}`));
    await tick();
    expect(r.of("permission_request").at(-1)).toMatchObject({ tool: "shell", input: { command: "printf alpha > alpha.txt" } });
    r.decide("allow");
    await tick();
    expect(r.wrote).toEqual(["y\n", "n\n", "n\n", "y\n", "y\n"]);
  });

  test("text that only looks like a question is not answered: more output follows, it is no whole line, or it ended with a newline", async () => {
    const r = reader();
    r.ask.attach(r.child);
    // A reply that quotes a question, split across two reads within the settle time.
    r.ask.bytes(bytes(`The tool will print:\n\nalpha.txt\n${CREATE}`));
    r.ask.bytes(bytes("\nand then wait.\n"));
    await tick();
    // A complete line with the question's text, and a question inside a longer line.
    r.ask.bytes(bytes(`\nalpha.txt\n${CREATE}\n`));
    r.ask.bytes(bytes(`\nalpha.txt\nIt asks "${CREATE}`));
    await tick();
    expect(r.wrote).toEqual([]);
    expect(r.of("permission_request")).toEqual([]);
    // The unterminated line that ends like a question is reported once, and nothing is written for it.
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("does not answer");
    await tick();
    expect(r.warnings).toHaveLength(1);
    // A chunk boundary inside the question, and inside a multibyte character, changes nothing.
    r.ask.bytes(bytes("\"\n\n"));
    const subject = bytes("données.txt\n");
    r.ask.bytes(subject.slice(0, 4)); r.ask.bytes(subject.slice(4));
    r.ask.bytes(bytes(CREATE.slice(0, 9)));
    await tick(2);
    r.ask.bytes(bytes(CREATE.slice(9)));
    await tick();
    expect(r.of("permission_request").map((event) => event.input.path)).toEqual(["données.txt"]);
    expect(r.fatals).toEqual([]);
  });

  test("a timeout, a supersede and a session that is ending answer no; a new turn's reset writes nothing to the old process", async () => {
    const r = reader();
    r.ask.attach(r.child);
    r.ask.bytes(bytes(`\nalpha.txt\n${CREATE}`));
    await tick(120);
    expect(r.of("permission_resolved").map((event) => event.resolution)).toEqual(["timeout"]);
    expect(r.wrote).toEqual(["n\n"]);
    r.ask.bytes(bytes(`\nbeta.txt\n${CREATE}`));
    await tick();
    r.ask.supersede();
    await tick();
    expect(r.of("permission_resolved").map((event) => event.resolution)).toEqual(["timeout", "superseded"]);
    expect(r.wrote).toEqual(["n\n", "n\n"]);
    // The session is ending: nobody is asked.
    r.state.open = false;
    r.ask.bytes(bytes(`\ngamma.txt\n${CREATE}`));
    await tick();
    expect(r.of("permission_request")).toHaveLength(2);
    expect(r.wrote).toEqual(["n\n", "n\n", "n\n"]);
    r.state.open = true;
    r.ask.bytes(bytes(`\ndelta.txt\n${CREATE}`));
    await tick();
    r.ask.reset();
    await tick();
    expect(r.of("permission_resolved").at(-1)!.resolution).toBe("superseded");
    expect(r.wrote).toHaveLength(3);
    // Before a process is attached nothing is answered; the question is answered once it is.
    r.ask.bytes(bytes(`\nomega.txt\n${CREATE}`));
    await tick();
    expect(r.of("permission_request")).toHaveLength(3);
    r.ask.attach(r.child);
    await tick();
    expect(r.of("permission_request").at(-1)!.input.path).toBe("omega.txt");
  });

  test("the last unterminated line is delivered at the end of the output, and invalid UTF-8 is the reader's fatal", () => {
    const r = reader();
    r.ask.attach(r.child);
    r.ask.bytes(bytes("one\r\n\r\ntwo"));
    r.ask.end();
    expect(r.lines).toEqual(["one\r", "two"]);
    r.ask.bytes(new Uint8Array([0xff, 0xfe, 10]));
    expect(r.fatals.map((fatal) => fatal.kind)).toEqual(["invalid-utf8"]);
    r.ask.bytes(bytes("after\n"));
    expect(r.lines).toEqual(["one\r", "two"]);
  });
});

function session(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(ROOT, "s-"));
  const cwd = join(dir, "work"), registry = join(dir, "registry"), home = join(dir, "aider-home");
  mkdirSync(cwd); mkdirSync(registry, { mode: 0o700 });
  const id = crypto.randomUUID();
  const events: Event[] = [], children: (FakeTurnProcess & { repeated: string[] })[] = [], commands: string[][] = [];
  const driver = new AiderSessionDriver({
    sessionId: id, resume: false, autonomy: "low", cwd, hermetic: false, sandboxed: true, sandboxTrust: "standard", sandboxNoNet: false, sandboxScrubEnv: false,
    passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: join(registry, "live-sessions.json"), harnessHome: home, providerBaseUrl: null,
    historyPath: aiderSessionHistoryPath(home, id), askSettleMs: 5, permissionTimeoutMs: 2_000,
    spawnTurn: async (argv: string[]) => {
      commands.push(argv);
      const child = Object.assign(fakeTurnProcess(), { repeated: [] as string[] });
      (child as unknown as { repeatRawUntilExit(text: string): { ok: true } }).repeatRawUntilExit = (text) => { child.repeated.push(text); return { ok: true }; };
      child.requestStop = () => { child.exit(null, "SIGTERM"); };
      children.push(child);
      return child;
    },
    sink: (line: string) => { events.push(JSON.parse(line)); },
    ...overrides,
  } as never);
  expect(driver.recordBeforeSpawn()).toBeNull();
  const code = driver.run();
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  return { driver, events, children, commands, code, send, of: (type: string) => events.filter((event) => event.type === type),
    out: (text: string) => driver.harnessBytesHooks()!.onBytes(bytes(text)),
    end: async () => { send({ type: "shutdown" }); const exit = await code; driver.dispose(); return exit; } };
}

describe("the aider driver asks the caller", () => {
  test("a low turn keeps its stdin empty until a question, forwards it, and writes the caller's answer", async () => {
    const s = session();
    s.send({ type: "user", text: "create alpha.txt" });
    await tick();
    expect(s.commands[0]).toContain("--no-fancy-input");
    expect(s.children[0]!.repeated).toEqual([]);
    s.out(before("alpha.txt") + CREATE);
    await tick();
    const request = s.of("permission_request")[0]!;
    expect(request).toMatchObject({ tool: "write", input: { path: "alpha.txt" }, raw: CREATE });
    // The transcript lines stay unknown events, the question among them.
    expect(s.of("unknown").map((event) => event.raw)).toContain(CREATE);
    s.send({ type: "permission_decision", request_id: "nope", decision: "allow" });
    s.send({ type: "permission_decision", request_id: request.request_id, decision: "allow", message: "x" });
    s.send({ type: "permission_response", request_id: request.request_id, decision: "allow" });
    await tick();
    expect(s.of("input_rejected").map((event) => event.reason)).toEqual(["unknown_request", "malformed"]);
    expect(s.children[0]!.wrote).toEqual(["y\n"]);
    expect(s.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow"]);
    // An interrupt supersedes what is pending.
    s.out(`Applied edit to alpha.txt\n\nbeta.txt\n${CREATE}`);
    await tick();
    s.send({ type: "interrupt" });
    await tick();
    expect(s.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow", "superseded"]);
    expect(s.of("turn_completed")).toHaveLength(1);
    expect(await s.end()).toBe(0);
    expect(s.events.at(-1)!.type).toBe("session_ended");
  });

  test("a session that ends answers a pending question no; a decision after it is rejected", async () => {
    const s = session();
    s.send({ type: "user", text: "create alpha.txt" });
    await tick();
    s.out(before("alpha.txt") + CREATE);
    await tick();
    const id = s.of("permission_request")[0]!.request_id as string;
    s.send({ type: "shutdown" });
    await tick();
    expect(s.of("permission_resolved").map((event) => event.resolution)).toEqual(["superseded"]);
    expect(s.children[0]!.wrote).toEqual(["n\n"]);
    s.send({ type: "permission_decision", request_id: id, decision: "allow" });
    await s.code;
    s.driver.dispose();
    expect(s.children[0]!.wrote).toEqual(["n\n"]);
  });

  for (const [name, overrides] of [["--permission-policy deny", { permissionPolicy: "deny" }], ["read-only", { autonomy: "read-only" }], ["medium", { autonomy: "medium" }], ["--tools none", { tools: "none" }]] as const) {
    test(`${name} keeps the decline carrier and the shared line reader: no question is forwarded`, async () => {
      const s = session(overrides);
      expect(s.driver.harnessBytesHooks()).toBeUndefined();
      s.send({ type: "user", text: "create alpha.txt" });
      await tick();
      expect(s.commands[0]).not.toContain("--no-fancy-input");
      expect(s.children[0]!.repeated).toHaveLength(1);
      expect(s.children[0]!.repeated[0]).toStartWith("n\n");
      s.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" });
      await tick();
      expect(s.of("input_rejected").map((event) => event.reason)).toEqual(["unknown_request"]);
      s.send({ type: "interrupt" });
      await tick();
      expect(await s.end()).toBe(0);
    });
  }
});
