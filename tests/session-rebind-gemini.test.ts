/** `session --resume <id> --rebind-cwd` on Gemini CLI. Gemini resolves a
 * session id only among the current directory's project, so the move is a
 * copy Gemini makes: `gemini --session-file <old file> --list-sessions` in
 * the new directory writes the session's messages into that project under
 * a new id, behind an info record that names the old file. The codemux
 * session id stays; the registry record maps it to the new id, and every
 * later `session/load` names that id (src/session/gemini-rebind.ts).
 * Seen live on 2026-12-11 on Linux, Gemini CLI 0.60.0, against a loopback
 * stand-in provider that reports what each request carried. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GEMINI_ACP_DRIVER_PROFILE, GeminiAcpSessionDriver } from "../src/session/gemini-acp-driver.js";
import { buildGeminiImportCommand, findGeminiSessionFile, importedGeminiSessionId, listGeminiSessionFiles } from "../src/session/gemini-rebind.js";
import { COPY_MOVE_AGENTS, NATIVE_SESSION } from "../src/session/rebind-state.js";
import { readRegistry } from "../src/session/registry.js";
import { craftEntry, nativeIds, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/gemini-rebind-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false }));

const OLD = "afdb307e-7f0c-408a-ab3f-a61a04acb2da";
const NEW = "5c0e1d2f-1111-4111-8111-222222222222";
/** What Gemini's import writes: a session of `id` whose first message names `source`. */
function imported(brand: string, id: string, source: string, project = "new"): string {
  const chats = join(brand, "tmp", project, "chats");
  mkdirSync(chats, { recursive: true });
  const file = join(chats, `session-1796989400881-${id.slice(0, 8)}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ sessionId: id, projectHash: "n" })}\n${JSON.stringify({ id: "import-1", type: "info", content: `Imported session from ${source}` })}\n`);
  return file;
}

/** A `.gemini` directory with one session file of `id` in `project`. */
function store(dir: string, id: string, project = "old"): { brand: string; file: string } {
  const brand = join(dir, ".gemini");
  const chats = join(brand, "tmp", project, "chats");
  mkdirSync(chats, { recursive: true });
  const file = join(chats, `session-2026-12-11T11-40-${id.slice(0, 8)}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ sessionId: id, projectHash: "h", kind: "main" })}\n${JSON.stringify({ id: "m1", type: "user", content: "hi" })}\n`);
  return { brand, file };
}

describe("the Gemini commands of a move", () => {
  test("the session file is found by id in whichever project holds it; a colliding prefix or a second copy is no match", () => {
    const dir = mkdtempSync(join(root, "find-"));
    const { brand, file } = store(dir, OLD);
    expect(findGeminiSessionFile(brand, OLD)).toBe(file);
    // Same first eight characters, another session.
    expect(findGeminiSessionFile(brand, `${OLD.slice(0, 8)}-0000-4000-8000-000000000000`)).toBeNull();
    expect(findGeminiSessionFile(brand, "../../etc")).toBeNull();
    expect(findGeminiSessionFile(join(dir, "absent"), OLD)).toBeNull();
    store(dir, OLD, "other");
    expect(findGeminiSessionFile(brand, OLD)).toBeNull();
  });

  test("the import command names the file and lists; a private home rides in the environment", () => {
    expect(buildGeminiImportCommand({ file: "/s/f.jsonl" })).toEqual(["gemini", "--sandbox=false", "--session-file", "/s/f.jsonl", "--list-sessions"]);
    expect(buildGeminiImportCommand({ file: "/s/f.jsonl", home: "/h", sandboxed: true }))
      .toEqual(["env", "GEMINI_CLI_HOME=/h", "gemini", "--sandbox=false", "--skip-trust", "--session-file", "/s/f.jsonl", "--list-sessions"]);
  });

  test("the imported id is the one new file whose first message names the old file", () => {
    const dir = mkdtempSync(join(root, "imported-"));
    const { brand, file } = store(dir, OLD);
    const before = listGeminiSessionFiles(brand)!.map((path) => path.slice(brand.length + 1));
    expect(before).toEqual([`tmp/old/chats/session-2026-12-11T11-40-${OLD.slice(0, 8)}.jsonl`]);
    expect(importedGeminiSessionId(brand, before, file)).toBeNull();
    // A new session that is no import of this file is not the copy.
    store(dir, "99999999-1111-4111-8111-111111111111", "new");
    imported(brand, "88888888-1111-4111-8111-111111111111", "/another/file.jsonl", "elsewhere");
    expect(importedGeminiSessionId(brand, before, file)).toBeNull();
    const copy = imported(brand, NEW, file);
    expect(importedGeminiSessionId(brand, before, file)).toBe(NEW);
    // A file that was there before the command is not the copy.
    expect(importedGeminiSessionId(brand, [...before, copy.slice(brand.length + 1)], file)).toBeNull();
    // Two copies (an earlier attempt left one): no single answer.
    imported(brand, "77777777-1111-4111-8111-111111111111", file, "third");
    expect(importedGeminiSessionId(brand, before, file)).toBeNull();
  });
});

function harness(dir: string, imports: boolean, code = 0) {
  const cwd = join(dir, "new");
  mkdirSync(cwd, { recursive: true });
  const { brand, file } = store(dir, OLD);
  const registryPath = join(dir, "reg", "live-sessions.json");
  seedRegistry(registryPath, [craftEntry({ id: OLD, agent: "gemini", cwd, harness_home: brand, owner_pid: process.pid })]);
  seedNativeIds(registryPath, { [OLD]: { cwd: "/old/place" } });
  const events: Record<string, any>[] = [];
  const commands: string[][] = [];
  const children: FakeTurnProcess[] = [];
  const driver: GeminiAcpSessionDriver = new GeminiAcpSessionDriver({
    profile: GEMINI_ACP_DRIVER_PROFILE, resumeSessionId: OLD, mintedSessionId: null, autonomy: "low", model: "synthetic",
    cwd, hermetic: false, sandboxed: false, sandboxTrust: "standard",
    sandboxNoNet: false, sandboxScrubEnv: false, passEnv: [], authorPrefix: false,
    sessionTimeoutMs: null, registryPath, harnessHome: brand, providerBaseUrl: null,
    privateHome: null, final: false, permissionPolicy: "deny",
    spawnTurn: async (build) => {
      const argv = build({});
      commands.push(argv);
      const child = fakeTurnProcess();
      children.push(child);
      if (argv.includes("--list-sessions")) {
        if (imports) imported(brand, NEW, file);
        queueMicrotask(() => { driver.handleHarnessLine("No previous sessions found for this project."); child.exit(code); });
      } else {
        child.endInput = () => child.exit(0);
      }
      child.requestStop = () => child.exit(0);
      return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  } as ConstructorParameters<typeof GeminiAcpSessionDriver>[0]);
  const exit = driver.run();
  const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  const last = () => JSON.parse(children.at(-1)!.wrote.at(-1)!);
  const reply = (result: unknown) => driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: last().id, result }));
  return { driver, events, commands, children, exit, tick, last, reply, cwd, file, registryPath };
}

describe("the move in the Gemini ACP driver", () => {
  test("the first turn imports the old file in the new directory, records the new id, and loads it", async () => {
    expect(COPY_MOVE_AGENTS.has("gemini")).toBe(true);
    Object.assign(NATIVE_SESSION, { id: null, movePending: true });
    const h = harness(mkdtempSync(join(root, "ok-")), true);
    h.driver.handleCallerLine(JSON.stringify({ type: "user", text: "where" }));
    await h.tick();
    expect(h.commands[0]).toEqual(["gemini", "--sandbox=false", "--session-file", h.file, "--list-sessions"]);
    expect(h.commands[1]).toContain("--acp");
    // The list's lines never reached the ACP transport or the caller.
    expect(h.events.some((event) => event.type === "error")).toBe(false);
    expect(h.last().method).toBe("initialize");
    h.reply({ protocolVersion: 1 });
    await h.tick();
    expect(h.last().method).toBe("session/load");
    expect(h.last().params).toMatchObject({ sessionId: NEW, cwd: h.cwd });
    h.reply({});
    await h.tick();
    const prompt = h.last();
    expect(prompt.method).toBe("session/prompt");
    expect(prompt.params.sessionId).toBe(NEW);
    h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: NEW,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "here" } } } }));
    h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } }));
    await h.tick();
    const turn = h.events.find((event) => event.type === "turn_completed")!;
    expect(turn.finish).toBe("end");
    // The caller's id never changes.
    expect(turn.session_id).toBe(OLD);
    expect(readRegistry(h.registryPath).outcome).toBe("ok");
    expect(nativeIds(h.registryPath)).toEqual({ [OLD]: { native_id: NEW, cwd: h.cwd } });
    h.driver.handleCallerEnd();
    expect(await h.exit).toBe(0);
    h.driver.dispose();
  });

  test("an import that leaves no copy, or that fails, ends the session with the move still pending", async () => {
    for (const [listed, code, message] of [[false, 0, "left no session that names the old file"], [true, 1, "exited with code 1"]] as const) {
      Object.assign(NATIVE_SESSION, { id: null, movePending: true });
      const h = harness(mkdtempSync(join(root, "fail-")), listed, code);
      h.driver.handleCallerLine(JSON.stringify({ type: "user", text: "where" }));
      expect(await h.exit).toBe(1);
      expect(h.commands).toHaveLength(1);
      const error = h.events.find((event) => event.type === "error")!;
      expect(error.message).toContain("could not move the gemini session");
      expect(error.message).toContain(message);
      expect(nativeIds(h.registryPath)).toEqual({ [OLD]: { cwd: "/old/place" } });
      h.driver.dispose();
    }
  });
});
