// What a launch asks scode about itself, answered without starting it.
//
// scode is one shell script that holds its own version as a constant and its
// own option list. A launch used to run it up to five times to read them,
// which took 0.2 s on an idle Mac and up to two minutes on a loaded one.
// The file that is about to run is read instead, at every question, so no
// answer can be out of date. A wrapper that runs another scode does not hold
// the constants; it is asked by running it, as before.
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;

export interface ScodeSelf {
  version: string;
  /** Whether the help text in the script has an entry for this option or variable. */
  documents(token: string): boolean;
}

/** scode's own statements in `path`, or null when the file is not scode's
 * script: no shell script, or not exactly one line for each constant. */
export function readScodeSelf(path: string): ScodeSelf | null {
  let text: string;
  try {
    const fd = openSync(path, "r");
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) return null;
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { return null; }
  if (!/^#!\/bin\/bash\b/.test(text)) return null;
  const names = text.match(/^readonly PROGRAM_NAME=.*$/gm) ?? [];
  const versions = text.match(/^readonly PROGRAM_VERSION=.*$/gm) ?? [];
  if (names.length !== 1 || names[0] !== 'readonly PROGRAM_NAME="scode"' || versions.length !== 1) return null;
  const version = /^readonly PROGRAM_VERSION="(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"$/.exec(versions[0]!)?.[1];
  return version === undefined ? null : { version, documents: (token) => new RegExp(`^  ${token}\\b`, "m").test(text) };
}

/** How long one process reuses the answer of an scode it had to run: long
 * enough for one launch, short for a session that starts many turns. */
const REUSE_MS = 60_000;
const answers = new Map<string, { at: number; answer: Promise<unknown> }>();

/** What an answer of a program that was run depends on: the file, its whole
 * environment, and its working directory. Null when the file cannot be
 * inspected; nothing is reused then. */
function answerKey(question: string, scode: string, workdir: string, env: Record<string, string>): string | null {
  try {
    const stat = statSync(scode, { bigint: true });
    const digest = createHash("sha256");
    for (const name of Object.keys(env).sort()) digest.update(`${name}\0${env[name] ?? ""}\0`);
    return [question, scode, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, digest.digest("hex"), workdir].join("\0");
  } catch { return null; }
}

/** Runs `ask` once for the same question to the same scode, so one launch
 * starts it once. Callers at the same time share the run. An answer that
 * `keep` rejects, and a failure, are asked again next time. */
export function askScodeOnce<T>(
  question: string, scode: string, workdir: string, env: Record<string, string>,
  ask: () => Promise<T>, keep: (answer: T) => boolean
): Promise<T> {
  const key = answerKey(question, scode, workdir, env);
  if (key === null) return ask();
  const known = answers.get(key);
  if (known !== undefined && performance.now() - known.at < REUSE_MS) return known.answer as Promise<T>;
  const answer = ask();
  answers.set(key, { at: performance.now(), answer });
  const forget = (): void => { if (answers.get(key)?.answer === answer) answers.delete(key); };
  answer.then((value) => { if (!keep(value)) forget(); }, forget);
  return answer;
}
