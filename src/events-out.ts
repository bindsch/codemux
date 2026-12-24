// `codemux run --events-out <path>`: the event stream of a headless run,
// saved while the run goes (docs/events-out.md).
//
// Two files, both created by codemux before the harness starts, mode 0600:
//   <path>          normalized: one JSON object per line
//   <path>.native   the harness's stdout, line for line
// Each line is written with one write call when its newline arrives, so a
// run that is killed leaves every finished line on disk.
import { closeSync, lstatSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { environmentSecrets, MIN_SECRET_LENGTH } from "./run-secrets.js";
import { EVENTS_COVERAGE, type EventsContents } from "./events-out-coverage.js";
import { lineClassifier, type EventFact, type EventType, type LineClassifier } from "./events-out-classify.js";
import { openStagingSync } from "./fs-durable.js";
import { MAX_CAPTURE_BYTES } from "./process-capture.js";
import { queryCredentials, secretRedactor, type SecretPieces, type SecretRedactor } from "./secret-redaction.js";
import type { AgentId, RunResult } from "./types.js";
import { UsageRefusalError } from "./validation.js";
import { writeAllSync } from "./write-all.js";

export { EVENTS_COVERAGE, type EventsContents } from "./events-out-coverage.js";

export const NATIVE_SUFFIX = ".native";
const NEWLINE = 0x0a;

/** The `events` member of the envelope's `codemux` block, and of the stderr line of a plain run. */
export interface EventsReport {
  path: string;
  native_path: string;
  contents: EventsContents;
  /** Normalized events written, by type. */
  counts: Partial<Record<EventType, number>>;
  native_bytes: number;
  /** Set when a write to the files failed (a full disk): the files end there. */
  write_error?: string;
}

function inside(directory: string, candidate: string): boolean {
  const rel = relative(directory, candidate);
  return rel === "" || (!isAbsolute(rel) && !rel.split(sep).includes(".."));
}

/** The parent resolved through symlinks, with the file name kept as given. */
function canonical(path: string): string {
  const parent = dirname(path);
  try { return join(realpathSync(parent), basename(path)); }
  catch { throw new UsageRefusalError(`--events-out: the directory ${parent} does not exist`); }
}

function real(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/**
 * The checked, absolute normalized path. Refused: an empty value, a
 * missing parent directory, a path whose file (or its `.native` sibling)
 * exists already, and, under the sandbox, a path the sandboxed child can
 * write. The child runs as the same user, so file modes do not stop it;
 * only the sandbox's path rules do.
 *
 * scode's default mode allows every write it does not name (its macOS
 * profile starts from `(allow default)`, and on Linux it binds the home
 * directory read-write), so under it no path is out of the child's reach:
 * the flag is refused unless the sandbox is strict (`--sandbox-strict`, or
 * the `untrusted` trust level). The strict sandbox denies by default and
 * grants on its own the working directory, a temporary directory and the
 * harness's state, which is kept in dot-directories of the home directory:
 * a path inside one of the three is refused here. The grants codemux adds
 * for the launch are checked when its scode command is built
 * (writableGrantOver). Without the sandbox nothing stops the child, and
 * the path is accepted wherever it is.
 */
export function checkedEventsOutPath(given: string, options: { sandboxed: boolean; strict?: boolean; cwd: string; home?: string; temp?: string }): string {
  if (given.trim() === "") throw new UsageRefusalError("--events-out requires a file path");
  const path = canonical(resolve(given));
  for (const file of [path, path + NATIVE_SUFFIX]) {
    let present = true;
    try { lstatSync(file); } catch { present = false; }
    if (present) throw new UsageRefusalError(`--events-out: ${file} exists already; name a new file`);
  }
  if (!statSync(dirname(path)).isDirectory()) throw new UsageRefusalError(`--events-out: ${dirname(path)} is not a directory`);
  if (!options.sandboxed) return path;
  if (options.strict !== true) throw new UsageRefusalError(DEFAULT_SANDBOX_REFUSAL);
  const refuse = (where: string): never => {
    throw new UsageRefusalError(`--events-out: ${path} is inside ${where}, which the sandboxed harness can write; name a path outside it`);
  };
  if (inside(real(options.cwd), path)) refuse("the working directory");
  if (inside(real(options.temp ?? tmpdir()), path)) refuse("the temporary directory");
  const home = real(options.home ?? homedir());
  const below = relative(home, path);
  if (inside(home, path) && below.startsWith(".")) refuse(`${join(home, below.split(sep)[0]!)}`);
  return path;
}

export const DEFAULT_SANDBOX_REFUSAL = "--events-out under the sandbox requires --sandbox-strict (or --sandbox-trust untrusted): " +
  "the default sandbox lets the harness write most paths outside its working directory, so the harness could rewrite the files; " +
  "with --no-sandbox the files are written without that protection";

/** Whether a scode command runs the strict sandbox, as codemux wrote it:
 * `--strict`, or `--trust untrusted`, before the `--` that ends scode's own options. */
export function scodeCommandIsStrict(scodeCommand: readonly string[]): boolean {
  const end = scodeCommand.indexOf("--");
  const options = end === -1 ? scodeCommand : scodeCommand.slice(0, end);
  return options.includes("--strict") || options.some((option, index) => option === "--trust" && options[index + 1] === "untrusted");
}

/** The paths a scode command lets the sandboxed child write, as codemux
 * wrote them in that command: every `--allow` and `--allow-staged` value
 * before the `--` that ends scode's own options, and the `-C` working
 * directory of a `--rw` launch. `--allow-ro` grants are not writable. */
export function writableSandboxGrants(scodeCommand: readonly string[]): Array<{ path: string; staged: boolean }> {
  const end = scodeCommand.indexOf("--");
  const options = end === -1 ? scodeCommand : scodeCommand.slice(0, end);
  const grants: Array<{ path: string; staged: boolean }> = [];
  for (const [index, option] of options.entries()) {
    const value = options[index + 1];
    if (value === undefined) continue;
    if (option === "--allow" || option === "--allow-staged") grants.push({ path: value, staged: option === "--allow-staged" });
    if (option === "-C" && options.includes("--rw")) grants.push({ path: value, staged: false });
  }
  return grants;
}

/** The writable grant of this launch's scode command that covers the
 * events path or its `.native` sibling, or null. The name-based refusal of
 * checkedEventsOutPath runs before the grants are known and covers what
 * the strict sandbox grants on its own; this one reads what codemux itself passes for
 * the launch (a harness state directory outside the home's dot-directories,
 * a login path, a Playwright socket directory, a strict runtime grant). A
 * staged grant also covers the staging names beside it (`<path>.tmp.*`). */
export function writableGrantOver(eventsPath: string, scodeCommand: readonly string[]): string | null {
  const files = [eventsPath, eventsPath + NATIVE_SUFFIX].map((file) => {
    try { return join(realpathSync(dirname(file)), basename(file)); } catch { return resolve(file); }
  });
  for (const grant of writableSandboxGrants(scodeCommand)) {
    const granted = real(grant.path);
    if (files.some((file) => inside(granted, file) || (grant.staged && file.startsWith(`${granted}.tmp.`)))) return grant.path;
  }
  return null;
}

/** The secrets codemux knows of for a run: the provider override's key, the
 * credential values of its URL query, and the values of the credential
 * variables the child receives. A value under eight characters is left
 * out, as for every registered secret (run-secrets.ts): a provider key
 * may be one byte long, and removing `1234` or `none` from the envelope's
 * text rewrote token counts and model names and could leave invalid JSON
 * (review a34). */
export function runSecrets(override: { apiKey?: string; baseUrl?: string } | null, environment: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  if (override?.apiKey) secrets.push(override.apiKey);
  if (override?.baseUrl) {
    try { secrets.push(...queryCredentials(new URL(override.baseUrl).search)); } catch { /* not a URL: no query */ }
  }
  return [...secrets.filter((secret) => secret.length >= MIN_SECRET_LENGTH), ...environmentSecrets(environment)];
}

/** Writes the two files of one run. `tapBytes` receives stdout exactly as
 * the runner read it (src/process-capture.ts). */
export class EventsRecorder {
  readonly nativePath: string;
  private nativeFd: number | null;
  private normalizedFd: number | null;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private overlong = false;
  private reader: SecretPieces | null = null;
  private readonly counts: Partial<Record<EventType, number>> = {};
  private nativeBytes = 0;
  private readonly classify: LineClassifier;
  private failure: string | null = null;

  constructor(
    readonly path: string,
    private readonly agent: AgentId,
    private readonly redact: SecretRedactor = secretRedactor([]),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.nativePath = path + NATIVE_SUFFIX;
    // O_EXCL and O_NOFOLLOW: a file or link planted at either name refuses the run.
    this.normalizedFd = openStagingSync(path, 0o600, true);
    try { this.nativeFd = openStagingSync(this.nativePath, 0o600, true); }
    catch (error) {
      // The normalized file was created one line above, by this call: it is removed, so a retry is not refused for it.
      closeSync(this.normalizedFd);
      try { unlinkSync(path); } catch { /* gone already */ }
      throw error;
    }
    this.classify = lineClassifier(agent);
  }

  tapBytes(bytes: Uint8Array): void {
    let start = 0;
    for (let at = bytes.indexOf(NEWLINE); at !== -1; at = bytes.indexOf(NEWLINE, start)) {
      this.pending.push(Buffer.from(bytes.subarray(start, at + 1)));
      this.line(Buffer.concat(this.pending));
      this.pending = [];
      this.pendingBytes = 0;
      start = at + 1;
    }
    if (start >= bytes.byteLength) return;
    this.pending.push(Buffer.from(bytes.subarray(start)));
    this.pendingBytes += bytes.byteLength - start;
    // A line past the capture bound is written through in pieces and not classified.
    if (this.pendingBytes > MAX_CAPTURE_BYTES) {
      this.piece(Buffer.concat(this.pending), false);
      this.pending = [];
      this.pendingBytes = 0;
      this.overlong = true;
    }
  }

  private write(fd: number | null, bytes: Uint8Array | string): void {
    if (fd === null || this.failure !== null) return;
    // A full disk must not fail the run it records: the files stop, and the report says so.
    try { writeAllSync(fd, bytes); }
    catch (error) { this.failure = error instanceof Error ? error.message : String(error); }
  }

  /** The line's bytes with the known secrets replaced; a line without one is unchanged. */
  private native(bytes: Buffer): string {
    let line: string | null = null;
    let out: Uint8Array = bytes;
    if (this.redact.active) {
      // latin1 keeps every byte, so a line that is not UTF-8 goes through unchanged around the secret.
      const utf8 = bytes.toString("utf8");
      const encoding = Buffer.from(utf8, "utf8").equals(bytes) ? "utf8" : "latin1";
      const clean = Buffer.from(this.redact.text(encoding === "utf8" ? utf8 : bytes.toString("latin1")), encoding);
      out = clean;
      line = clean.toString("utf8");
    }
    this.nativeBytes += out.byteLength;
    this.write(this.nativeFd, out);
    return line ?? bytes.toString("utf8");
  }

  /** One piece of an overlong line. The pieces of a line share one
   * reading of the secrets, which holds back an end that could start a
   * secret until the next piece: redacted each on its own, a secret cut
   * between two pieces matched in neither (review 30). */
  private piece(bytes: Buffer, last: boolean): void {
    this.reader ??= this.redact.pieces();
    const out = last ? Buffer.concat([this.reader.push(bytes), this.reader.end()]) : this.reader.push(bytes);
    if (last) this.reader = null;
    this.nativeBytes += out.byteLength;
    this.write(this.nativeFd, out);
  }

  private line(bytes: Buffer): void {
    if (this.overlong) {
      this.piece(bytes, true);
      this.overlong = false;
      this.event({ type: "other" }, null, { truncated: true });
      return;
    }
    const written = this.native(bytes);
    const line = written.replace(/\r?\n$/, "");
    if (line.trim() === "") return;
    const parsed = parsedLine(line);
    const facts = parsed === null ? [{ type: "output" as const }] : this.classify(parsed.text, parsed.value);
    for (const fact of facts) this.event(fact, parsed === null ? line : parsed.value);
  }

  private event(fact: EventFact, raw: unknown, extra: Record<string, unknown> = {}): void {
    const { type, ...fields } = fact;
    this.counts[type] = (this.counts[type] ?? 0) + 1;
    this.write(this.normalizedFd, `${JSON.stringify({ type, timestamp: this.now().toISOString(), harness: this.agent, ...fields, ...extra, raw })}\n`);
  }

  /** Ends the files: the unfinished last line, then, for a harness whose
   * stream names no message, the run's final answer as one `message`. */
  finish(result?: Pick<RunResult, "reply" | "stdout">, answer?: string | null): EventsReport {
    // An overlong line whose last piece was flushed has nothing pending and still ends here.
    if (this.pending.length > 0 || this.overlong) {
      const rest = Buffer.concat(this.pending);
      this.pending = [];
      this.line(rest);
    }
    const final = answer ?? result?.reply;
    if ((this.counts.message ?? 0) === 0 && typeof final === "string" && final.trim() !== "") {
      // The answer codemux itself read (Aider's chat history), so there is no native line for it.
      this.event({ type: "message", role: "assistant", text: this.redact.text(final) }, null, { source: "codemux" });
    }
    if (this.failure !== null) this.close();
    return { path: this.path, native_path: this.nativePath, contents: this.contents(), counts: { ...this.counts }, native_bytes: this.nativeBytes,
      ...(this.failure === null ? {} : { write_error: this.failure }) };
  }

  /** The declared level, lowered to what this run's stream showed: a
   * stream with no JSON event line (the legacy Qwen binary) is final-only. */
  private contents(): EventsContents {
    const declared = EVENTS_COVERAGE[this.agent].contents;
    const structured = Object.entries(this.counts).some(([type, count]) => type !== "output" && type !== "message" && (count ?? 0) > 0);
    return declared === "full" && !structured && (this.counts.output ?? 0) > 0 ? "final-only" : declared;
  }

  /** Closes and removes both files. Only for a launch refused before its
   * harness started: the files are the empty ones this recorder created. */
  discard(): void {
    this.close();
    for (const file of [this.path, this.nativePath]) try { unlinkSync(file); } catch { /* gone already */ }
  }

  close(): void {
    for (const fd of [this.nativeFd, this.normalizedFd]) {
      if (fd !== null) try { closeSync(fd); } catch { /* closed already */ }
    }
    this.nativeFd = this.normalizedFd = null;
  }
}

/** The JSON object a line holds. A JSON-RPC body followed on the same line
 * by the next frame's `Content-Length` header is read without the header. */
function parsedLine(line: string): { text: string; value: Record<string, unknown> } | null {
  for (const text of [line, line.replace(/Content-Length: \d+\r?$/, "")]) {
    if (!text.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return { text, value: value as Record<string, unknown> };
    } catch { /* not JSON */ }
  }
  return null;
}
