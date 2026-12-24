// Review 29: the refresh guard (correctness 4, 5), the security findings,
// the contract findings and the edge findings.
import { afterAll, expect, spyOn, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kimiSessionDirectories } from "../src/adapters/kimi-spend.js";
import { AnswerStreamFold } from "../src/answer-stream-fold.js";
import type { CallRecord } from "../src/call-log.js";
import { printTable } from "../src/calls-command.js";
import { printTotals } from "../src/calls-totals.js";
import { claudeRecordFiles } from "../src/claude-record-budget.js";
import { coveredByNoProxy, refreshGuardEnvironment, withheldNoProxyEntries } from "../src/claude-refresh-guard.js";
import { startRefreshGuardProxy } from "../src/claude-refresh-guard-proxy.js";
import { isCredentialEnvName } from "../src/credential-env-names.js";
import { cursorChatDirectories } from "../src/cursor-record-budget.js";
import { writeOwnedSync } from "../src/fs-durable.js";
import { CANARY_MARKER_PATTERN, CANARY_SCAN_OVERFLOW, evaluateCanary } from "../src/hermetic-canary.js";
import { hermeticShadowPaths } from "../src/hermetic-shadow.js";
import { KimiPlainFold } from "../src/plain-unwrap/kimi-fold.js";
import { emptyUsage } from "../src/result-envelope/common.js";
import { withKeepEnvExemption } from "../src/sandbox.js";
import { StreamMarkerScan } from "../src/stream-marker-scan.js";
import { formatResetTime } from "../src/usage-protocol.js";
import { UsageRefusalError } from "../src/validation.js";
import { BASE_RECORD } from "./helpers/call-log.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review29-edges-")));
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(root, { recursive: true, force: true });
});
const dir = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };
const file = (path: string, text = ""): string => { dir(join(path, "..")); writeFileSync(path, text); return path; };
const repo = (source: string): string => readFileSync(join(import.meta.dir, "..", source), "utf8");

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as { port: number }).port;
}

test("the guard proxy delivers the whole response to a reader that is slower than the upstream's close", async () => {
  const BYTES = 8 * 1024 * 1024;
  const head = `HTTP/1.1 200 OK\r\nContent-Length: ${BYTES}\r\nConnection: close\r\n\r\n`;
  const target = await listen(createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => { socket.write(head); socket.end(Buffer.alloc(BYTES, 0x61)); });
  }));
  const proxy = await startRefreshGuardProxy([]);
  const received = await new Promise<number>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: proxy.port });
    let total = 0;
    socket.on("connect", () => socket.write(`GET http://127.0.0.1:${target}/big HTTP/1.1\r\nHost: x\r\n\r\n`));
    socket.on("data", (chunk) => {
      total += chunk.length;
      // The reader stays slower than the upstream to the end: when the upstream closes, the proxy still holds bytes for it.
      socket.pause();
      setTimeout(() => socket.resume(), 3);
    });
    socket.on("close", () => resolve(total));
    socket.on("error", reject);
  });
  expect(received).toBe(head.length + BYTES);
  await proxy.close();
}, 20_000);

test("a NO_PROXY entry that covers a token host is withheld from the child and honored by the guard", async () => {
  const environment = { HTTPS_PROXY: "http://corp:3128", NO_PROXY: ".anthropic.com, internal.test:8443, *.Claude.com" };
  expect(withheldNoProxyEntries(environment)).toEqual(["anthropic.com", "claude.com"]);
  expect(withheldNoProxyEntries({ NO_PROXY: "*" })).toEqual(["*"]);
  expect(refreshGuardEnvironment(1, environment).NO_PROXY).not.toContain("anthropic.com");
  expect(coveredByNoProxy(["anthropic.com"], "API.anthropic.com")).toBe(true);
  expect(coveredByNoProxy(["anthropic.com"], "anthropic.com")).toBe(true);
  expect(coveredByNoProxy(["anthropic.com"], "notanthropic.com")).toBe(false);
  expect(coveredByNoProxy(["*"], "example.com")).toBe(true);

  const dialed: string[] = [];
  const sink = await listen(createServer((socket) => { socket.on("error", () => {}); socket.on("data", () => socket.end()); }));
  const proxy = await startRefreshGuardProxy(["platform.claude.com"],
    { host: "corp", port: 3128, direct: (host) => coveredByNoProxy(["anthropic.com", "claude.com"], host) },
    (host, port) => { dialed.push(`${host}:${port}`); return connect({ host: "127.0.0.1", port: sink }); });
  const ask = (request: string): Promise<string> => new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: proxy.port });
    let text = "";
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); if (text.includes("\r\n\r\n")) socket.end("x"); });
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
  // The host the child reached directly is dialed directly, with the tunnel answered by the guard.
  expect(await ask("CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 200 Connection Established");
  await ask("CONNECT example.com:443 HTTP/1.1\r\n\r\n");
  // A token host stays refused, whatever NO_PROXY says.
  expect(await ask("CONNECT platform.claude.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  expect(dialed).toEqual(["api.anthropic.com:443", "corp:3128"]);
  await proxy.close();
});

test("a hermetic walk that reaches its directory bound refuses the launch, on Cursor and on Gemini", () => {
  const top = dir(join(root, "shadow"));
  dir(join(top, ".git"));
  for (const name of ["a1", "a2", "a3", "a4"]) dir(join(top, "a", name));
  const nested = file(join(top, "src", "pkg", "AGENTS.md"));
  file(join(top, "src", "pkg", "GEMINI.md"));
  for (const agent of ["cursor", "gemini"] as const) {
    let thrown: unknown;
    try { hermeticShadowPaths(agent, top, 4); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toContain(`${agent} --hermetic found more than 4 directories below ${top}`);
  }
  // Within the bound the nested file is found and hidden.
  expect(hermeticShadowPaths("cursor", top)).toContain(nested);
  expect(repo("docs/isolation.md")).toContain("A tree with more directories than that refuses the launch");
});

test("the saved Cursor session token and an experiment relay token are credentials: keep-env is required for them", () => {
  expect(isCredentialEnvName("CURSOR_AUTH_TOKEN")).toBe(true);
  expect(isCredentialEnvName("CODEMUX_PI_EXPERIMENT_TOKEN")).toBe(true);
  expect(isCredentialEnvName("CURSOR_CONFIG_DIR")).toBe(false);
  const exempt = withKeepEnvExemption({ scrubEnv: true }, { HOME: "/private/home", CURSOR_AUTH_TOKEN: "synthetic" }, false);
  expect(exempt.keepEnv).toContain("CURSOR_AUTH_TOKEN");
  expect(exempt.keepEnvRequired).toBe(true);
  expect(withKeepEnvExemption({ scrubEnv: true }, { HOME: "/private/home" }, false).keepEnvRequired).toBe(false);
});

test("contracts: the changelog, the agy adapter comment and the token-limits table say what the code does", () => {
  const changelog = repo("CHANGELOG.md");
  expect(changelog).not.toContain("a format the meter does not read (Ollama's own API, Cohere), models of one run on different endpoints, and Goose's JSON-defined providers.");
  expect(changelog).toContain("Still refused before launch, with the cause: AWS-signed providers, and models of one run whose requests go to different whole request URLs.");
  const agy = repo("src/adapters/agy-provider.ts");
  expect(agy).not.toContain("refused elsewhere");
  expect(agy).toContain("`run`, `check`, session, and TUI");
  expect(repo("src/session/session-meter.ts")).toMatch(/agy: \["maxOutputTokens", "maxContextTokens"\]/);
  expect(repo("docs/provider-overrides.md")).toContain("| Antigravity | Provider meter on run, check, session, and TUI | Provider meter on run, check, session, and TUI |");
});

test("the bound on record files counts the launch's own records, after the older ones are left out", () => {
  // Claude Code: a project directory with more old conversations than the bound.
  const project = dir(join(root, "claude-project"));
  for (let index = 0; index < 6; index++) { file(join(project, `old-${index}.jsonl`)); file(join(project, `old-${index}`, "subagents", "agent.jsonl")); }
  const claudeBefore = new Set(claudeRecordFiles(project));
  expect(claudeBefore.size).toBe(12);
  const fresh = [file(join(project, "new.jsonl")), file(join(project, "new", "subagents", "agent.jsonl"))];
  expect(claudeRecordFiles(project, claudeBefore, 2).sort()).toEqual(fresh.sort());
  // Kimi Code: sessions/<workspace>/session_<id>.
  const kimi = dir(join(root, "kimi"));
  for (let index = 0; index < 6; index++) dir(join(kimi, "sessions", `w${index}`, `session_old${index}`));
  const kimiBefore = new Set(kimiSessionDirectories(kimi));
  expect(kimiBefore.size).toBe(6);
  const session = dir(join(kimi, "sessions", "w5", "session_new"));
  expect(kimiSessionDirectories(kimi, kimiBefore, 1)).toEqual([session]);
  // Cursor: chats/<project>/<chat id>.
  const cursor = dir(join(root, "cursor"));
  for (let index = 0; index < 6; index++) dir(join(cursor, "chats", "p", `old${index}`));
  const cursorBefore = new Set(cursorChatDirectories(cursor));
  expect(cursorBefore.size).toBe(6);
  const chat = dir(join(cursor, "chats", "p", "new"));
  expect(cursorChatDirectories(cursor, undefined, cursorBefore, 1)).toEqual([chat]);
});

test("writeOwnedSync does not write through a hard link: the other name keeps its content and mode", () => {
  const home = dir(join(root, "owned"));
  const operator = file(join(home, "operator.json"), '{"operator":true}');
  const before = statSync(operator).mode & 0o777;
  const planted = join(home, "mcp.json");
  linkSync(operator, planted);
  writeOwnedSync(planted, '{"mcpServers":{}}', 0o600);
  expect(readFileSync(operator, "utf8")).toBe('{"operator":true}');
  expect(statSync(operator).mode & 0o777).toBe(before);
  expect(statSync(operator).nlink).toBe(1);
  expect(readFileSync(planted, "utf8")).toBe('{"mcpServers":{}}');
  expect(statSync(planted).mode & 0o777).toBe(0o600);
  // An ordinary file is replaced in place, a shorter text leaving no tail, and a link is still refused.
  writeOwnedSync(planted, "{}", 0o600);
  expect(readFileSync(planted, "utf8")).toBe("{}");
  const link = join(home, "link.json");
  symlinkSync(operator, link);
  expect(() => writeOwnedSync(link, "x", 0o600)).toThrow();
  expect(readFileSync(operator, "utf8")).toBe('{"operator":true}');
});

test("repeats of one marker do not hide another, and a scan past its bound fails the check", () => {
  const marker = (index: number): string => `CODEMUX-CANARY-${index.toString(16).toUpperCase().padStart(8, "0")}`;
  expect(CANARY_MARKER_PATTERN.test(CANARY_SCAN_OVERFLOW)).toBe(false);
  const repeats = `${`{"type":"tool","text":"${marker(1)} "}\n`.repeat(2000)}{"type":"tool","text":"${marker(2)}"}\n`;
  const fold = new AnswerStreamFold(() => "drop");
  fold.push(repeats);
  fold.finish();
  expect(fold.droppedMarkerEvidence()).toContain(marker(2));
  expect(fold.droppedMarkerEvidence().split(marker(1)).length - 1).toBe(1);
  const scan = new StreamMarkerScan();
  scan.push(repeats);
  expect(scan.evidence()).toContain(marker(2));
  expect(scan.evidence()).not.toContain(CANARY_SCAN_OVERFLOW);
  // More distinct markers than a scan keeps: the evidence says so, and the verdict is not clean.
  const many = new StreamMarkerScan();
  for (let index = 0; index < 1100; index++) many.push(`${marker(index)}\n`);
  expect(many.evidence()).toContain(CANARY_SCAN_OVERFLOW);
  expect(evaluateCanary(`OK\n${many.evidence()}`, marker(1099), "OK")).toMatchObject({ kind: "leak", what: "other" });
  expect(evaluateCanary("OK", marker(1), "OK")).toEqual({ kind: "clean" });
  // The Kimi fold keeps its evidence the same way.
  const kimi = new KimiPlainFold() as unknown as { recordEveryMatch(text: string, seen: number): void; droppedMarkerEvidence(): string };
  kimi.recordEveryMatch(`${`${marker(1)} `.repeat(2000)}${marker(2)}`, 0);
  expect(kimi.droppedMarkerEvidence()).toContain(marker(2));
});

function totals(records: CallRecord[]): string[] {
  const lines: string[] = [];
  const output = spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
  try { printTotals(records); return lines; } finally { output.mockRestore(); }
}

test("calls totals never say every cost was unreported while a record reported an estimate", () => {
  const estimate: CallRecord = { ...BASE_RECORD, agent: "claude", usage: { ...emptyUsage(), cost_usd: 0.5 } };
  const silent: CallRecord = { ...BASE_RECORD, agent: "gemini", usage: emptyUsage() };
  const mixed = totals([estimate, silent])[0]!;
  expect(mixed).toContain("cost=unknown");
  expect(mixed).not.toContain("cost: all");
  expect(mixed).toContain("cost: 1");
  expect(mixed).toContain("no billed cost: every cost reported is an estimate, shown below");
  const onlyEstimates = totals([estimate])[0]!;
  expect(onlyEstimates).toContain("no billed cost: every cost reported is an estimate, shown below");
  // With no estimate at all, "all N" is true and stays.
  expect(totals([silent, silent])[0]!).toContain("cost: all 2");
});

test("a reset instant in the past says how long ago it was; only the last minute reads as now", () => {
  const now = new Date("2026-12-24T12:00:00Z");
  expect(formatResetTime("2026-12-21T12:00:00Z", now)).toEndWith("(3 d 0 h ago)");
  expect(formatResetTime("2026-12-24T10:30:00Z", now)).toEndWith("(1 h 30 m ago)");
  expect(formatResetTime("2026-12-24T11:59:30Z", now)).toEndWith("(now)");
  expect(formatResetTime("2026-12-24T12:00:00Z", now)).toEndWith("(now)");
  expect(formatResetTime("2026-12-24T13:05:00Z", now)).toEndWith("(in 1 h 5 m)");
});

test("the calls table renders the longest ledger `-n` allows, with no call that takes one argument per record", () => {
  expect(repo("src/calls-command.ts")).not.toMatch(/Math\.max\([^)]*\.\.\.records/);
  const records: CallRecord[] = Array.from({ length: 100_000 }, () => BASE_RECORD);
  let lines = 0;
  const output = spyOn(console, "log").mockImplementation(() => { lines += 1; });
  try { printTable(records); } finally { output.mockRestore(); }
  expect(lines).toBeGreaterThanOrEqual(100_000);
});
