/** `session --resume <id> --rebind-cwd` on Gemini CLI. Gemini resolves a
 * session id only among the chats of the current directory's project, so
 * a moved session is a copy Gemini makes (src/session/turn-driver-move.ts):
 * `--session-file <path>` reads a session file by path and writes its user
 * and model messages into the current project under a new id
 * (gemini-LUNNHKPJ.js:16821-16875, 0.60.0), and `--list-sessions` in the
 * same command ends the process after the copy. The copy's first message
 * is an info record that names the file it came from; codemux finds the
 * new session by that record among the files the command added. Codemux
 * reads the store and writes nothing in it; the old session is left as it
 * was. */
import { opendirSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";
import { GEMINI_SESSION_ID_PATTERN } from "./gemini-session.js";
import { geminiSessionFileKind } from "./gemini-store-guard.js";
import type { GeminiTurnSettings } from "./gemini-settings.js";
import type { TurnCommandInput } from "./turn-driver-types.js";
import type { TurnCopyMove } from "./turn-driver-move.js";

const MAX_ENTRIES = 50_000;
const MAX_BYTES = 64 * 1024 * 1024;

/** Every session file under `brandHome` (the `.gemini` directory), or
 * null when the store is too large to list. */
export function listGeminiSessionFiles(brandHome: string): string[] | null {
  const files: string[] = [];
  let projects: string[];
  try { projects = readdirSync(join(brandHome, "tmp")); } catch { return files; }
  for (const project of projects) {
    const chats = join(brandHome, "tmp", project, "chats");
    let directory;
    try { directory = opendirSync(chats); } catch { continue; }
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (!entry.isFile() || !entry.name.startsWith("session-") || !entry.name.endsWith(".jsonl")) continue;
        if (files.push(join(chats, entry.name)) > MAX_ENTRIES) return null;
      }
    } finally { directory.closeSync(); }
  }
  return files;
}

/** The first `count` records of a session file; null when unreadable. */
function headRecords(path: string, count: number): unknown[] | null {
  try {
    const text = readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: "Gemini session", noFollow: true });
    return text.split("\n", count).filter((line) => line !== "").map((line) => JSON.parse(line) as unknown);
  } catch { return null; }
}
const field = (record: unknown, key: string): unknown =>
  typeof record === "object" && record !== null ? (record as Record<string, unknown>)[key] : undefined;

/** The transcript of `sessionId` under `brandHome`, whichever project
 * holds it. Eight characters of an id can collide, so the file's first
 * record decides. Several files can carry the id: every `session/load`
 * leaves a file with the session's metadata and setup message beside the
 * transcript (src/session/gemini-store-guard.ts), and Gemini skips such a
 * file when it resolves a session. The transcript is the one file with a
 * message Gemini would resume. Null when no file carries the id, when
 * two files hold such messages, or when one of several cannot be read. */
export function findGeminiSessionFile(brandHome: string, sessionId: string): string | null {
  if (!GEMINI_SESSION_ID_PATTERN.test(sessionId)) return null;
  const named = (listGeminiSessionFiles(brandHome) ?? [])
    .filter((path) => path.endsWith(`-${sessionId.slice(0, 8)}.jsonl`) && field(headRecords(path, 1)?.[0], "sessionId") === sessionId);
  if (named.length <= 1) return named[0] ?? null;
  const kinds = named.map((path) => geminiSessionFileKind(path, sessionId, MAX_BYTES));
  const transcripts = named.filter((_, index) => kinds[index] === "transcript");
  return transcripts.length === 1 && !kinds.includes("unknown") ? transcripts[0]! : null;
}

/** The id of the session Gemini imported from `source`: the one file
 * absent from `before` whose first message is Gemini's import record of
 * that path. `before` holds paths relative to the store. Null when none
 * or several match. */
export function importedGeminiSessionId(brandHome: string, before: readonly string[], source: string): string | null {
  const known = new Set(before);
  const ids = (listGeminiSessionFiles(brandHome) ?? []).filter((path) => !known.has(relative(brandHome, path))).flatMap((path) => {
    const [metadata, first] = headRecords(path, 2) ?? [];
    const id = field(metadata, "sessionId");
    return field(first, "type") === "info" && field(first, "content") === `Imported session from ${source}` &&
      typeof id === "string" && GEMINI_SESSION_ID_PATTERN.test(id) ? [id] : [];
  });
  return ids.length === 1 ? ids[0]! : null;
}

/** The command that copies the session file into the process directory's
 * project and lists that project's sessions. */
export function buildGeminiImportCommand(options: { file: string; home?: string; sandboxed?: boolean }): string[] {
  const command = options.home === undefined ? ["gemini"] : ["env", `GEMINI_CLI_HOME=${options.home}`, "gemini"];
  command.push("--sandbox=false", ...(options.sandboxed === true ? ["--skip-trust"] : []), "--session-file", options.file, "--list-sessions");
  return command;
}

/** The `.gemini` directory a turn's command runs with. */
function brandHome(input: TurnCommandInput, harnessHome: string): { home: string | undefined; brand: string } {
  const home = (input as TurnCommandInput & GeminiTurnSettings).geminiHome ?? input.hermeticHome ?? undefined;
  return { home, brand: home === undefined ? harnessHome : join(home, ".gemini") };
}

export const GEMINI_COPY_MOVE: TurnCopyMove = {
  async copy(run, target) {
    let made: { brand: string; before: string[]; file: string } | null = null;
    const listed = await run("import", (input) => {
      const { home, brand } = brandHome(input, target.harnessHome);
      const file = findGeminiSessionFile(brand, target.sessionId);
      const before = listGeminiSessionFiles(brand);
      if (file === null || before === null) throw new Error(`no single Gemini transcript names ${target.sessionId} under ${brand}`);
      made = { brand, before: before.map((path) => relative(brand, path)), file };
      return buildGeminiImportCommand({ file, home, sandboxed: input.sandboxed });
    });
    if (listed === null || made === null) return null;
    const { brand, before, file } = made as { brand: string; before: string[]; file: string };
    // A plain session's turn runs under a per-process GEMINI_CLI_HOME whose
    // store is the account's own: that home is gone once the command ends.
    const id = importedGeminiSessionId(brand, before, file) ?? importedGeminiSessionId(target.harnessHome, before, file);
    if (id === null) throw new Error("Gemini's import left no session that names the old file");
    return id;
  },
};
