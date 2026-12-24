/**
 * A disk cache for the answers of src/own-route-litellm.ts, so that only
 * the first launch of a configuration pays for starting the harness's
 * Python interpreter (about 2.5 s for Aider, 4.5 s for OpenHands).
 *
 * An answer depends on the installed harness and litellm, on the models
 * asked about, on the environment the harness would get, and for Aider on
 * the files Aider loads. The key is a digest of all of them:
 *
 * - the versions of the harness and of litellm, read from the names of
 *   their `dist-info` directories beside the interpreter, with no process
 *   started. A harness without such a directory is not cached;
 * - the question (the models and base URLs, or Aider's model and mode);
 * - every variable of the harness's environment by name. The value is in
 *   the digest too, except for a variable whose name marks a credential
 *   (KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL): of those only the presence
 *   counts, which is all an endpoint depends on, so no digest of a key is
 *   ever written to disk;
 * - for Aider, the path, size and modification time of each `.env`,
 *   `.aider.conf.yml` and model settings file it would load (home, Git
 *   root, working directory), and of `~/.aider/oauth-keys.env`.
 *
 * The file holds model names, provider names and URLs, never a key. It is
 * `own-route-litellm.json` in codemux's cache directory
 * (`$XDG_CACHE_HOME/codemux`, else `~/Library/Caches/codemux` on macOS and
 * `~/.cache/codemux` elsewhere), mode 0600 in a directory of mode 0700,
 * and keeps the newest entries. A cache that cannot be read or written is
 * skipped: the helper runs.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const FILE = "own-route-litellm.json";
const MAX_ENTRIES = 64;
const MAX_BYTES = 1024 * 1024;
const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
/** The packages whose versions decide an answer. */
const PACKAGES = /^(litellm|aider_chat|openhands|openhands_sdk)-(.+)\.dist-info$/;

/** Codemux's cache file for an environment, or null when the environment names no home. */
export function litellmCacheFile(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const xdg = environment.XDG_CACHE_HOME, home = environment.HOME;
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, "codemux", FILE);
  if (home === undefined || !isAbsolute(home)) return null;
  return join(home, platform === "darwin" ? "Library/Caches" : ".cache", "codemux", FILE);
}

/** The versions of the harness and litellm in the interpreter's environment (`<prefix>/bin/python`), or null. */
export function installedVersions(interpreter: string): string | null {
  const lib = join(dirname(dirname(interpreter)), "lib");
  try {
    const found: string[] = [];
    for (const python of readdirSync(lib).filter((name) => name.startsWith("python")).sort()) {
      let names: string[];
      try { names = readdirSync(join(lib, python, "site-packages")); } catch { continue; }
      for (const name of names) { const match = PACKAGES.exec(name); if (match) found.push(`${match[1]}=${match[2]}`); }
    }
    return found.some((entry) => entry.startsWith("litellm=")) ? found.sort().join(",") : null;
  } catch { return null; }
}

/** The names Aider reads from the home directory, the Git root and the working directory (aider/main.py). */
const AIDER_LOADED = [".env", ".aider.conf.yml", ".aider.model.settings.yml"];

function gitRoot(start: string): string | null {
  for (let directory = start; ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return directory;
    if (dirname(directory) === directory) return null;
  }
}

/** The files Aider loads that can change the run's models or endpoints, as path, size and modification time. */
function aiderFiles(home: string | undefined, cwd: string, settings: string): string[] {
  const directories = [...new Set([home, gitRoot(cwd), cwd].filter((entry): entry is string => typeof entry === "string" && isAbsolute(entry)))];
  const paths = [...directories.flatMap((directory) => AIDER_LOADED.map((name) => join(directory, name))),
    ...(home !== undefined && isAbsolute(home) ? [join(home, ".aider", "oauth-keys.env")] : []), settings];
  return paths.map((path) => {
    try { const stat = statSync(path); return `${path}:${stat.size}:${stat.mtimeMs}`; } catch { return `${path}:absent`; }
  });
}

export interface LitellmCacheQuestion {
  script: string;
  environment: Record<string, string>;
  cwd?: string;
  models?: unknown;
  aider?: { model?: string; settings_file: string; config_file?: string; isolated: boolean };
}

/** The key of a question for an interpreter, or null when its versions cannot be read. */
export function litellmCacheKey(question: LitellmCacheQuestion, interpreter: string): string | null {
  const versions = installedVersions(interpreter);
  if (versions === null) return null;
  const environment = Object.entries(question.environment).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => CREDENTIAL_NAME.test(name) ? [name, value === "" ? "empty" : "set"] : [name, value]);
  const cwd = question.cwd ?? process.cwd();
  const files = question.aider === undefined ? [] : aiderFiles(question.aider.isolated ? undefined : question.environment.HOME, cwd, question.aider.settings_file);
  return createHash("sha256").update(JSON.stringify([1, question.script, interpreter, versions, question.models ?? null, question.aider ?? null,
    question.aider === undefined ? null : cwd, environment, files])).digest("hex");
}

type Stored = { entries: Array<{ key: string; answer: unknown }> };

function load(file: string): Stored {
  try {
    if (statSync(file).size > MAX_BYTES) return { entries: [] };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Stored> | null;
    const entries = Array.isArray(parsed?.entries) ? parsed.entries.filter((entry) => typeof entry?.key === "string" && typeof entry.answer === "object" && entry.answer !== null) : [];
    return { entries };
  } catch { return { entries: [] }; }
}

export function readLitellmCache(file: string, key: string): unknown {
  return load(file).entries.find((entry) => entry.key === key)?.answer ?? null;
}

/** Stores an answer, newest last. Written beside the file and renamed over it; a failure is ignored. */
export function writeLitellmCache(file: string, key: string, answer: unknown): void {
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const entries = [...load(file).entries.filter((entry) => entry.key !== key), { key, answer }].slice(-MAX_ENTRIES);
    writeFileSync(temporary, JSON.stringify({ entries }), { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch {
    try { unlinkSync(temporary); } catch { /* never written */ }
  }
}
