/**
 * The one registration point for the secrets codemux itself gives a child:
 * a value it places in the child's environment, in its argv, or in a file
 * written for the run. Every such site calls `registerRunSecret`, and the
 * redactor of the launch (`runSecretRedactor`) knows each registered value
 * from then on, whenever it was registered.
 *
 * Two sites register for every harness and route at once:
 *   - the spawn functions (src/guarded-spawn.ts) register every credential
 *     variable of the environment a child is started with;
 *   - `readProviderOverride` (src/provider-override.ts) registers the
 *     override's key and the credentials of its URL query.
 * A secret that reaches the child another way (a relay token written to a
 * settings file, a login token copied into a private home, the meter's
 * stand-in key and gate path) is registered where it is made or read.
 * tests/run-secrets-sites.test.ts fails when a file that makes or reads
 * such a value does not register it.
 *
 * The set belongs to the process: one codemux process serves one launch or
 * one session.
 */
import { isSecretEnvName } from "./credential-env-names.js";
import { queryCredentials, secretRedactor, type SecretPieces, type SecretRedactor } from "./secret-redaction.js";

/** A value shorter than this is not registered: removing a short common
 * string (a placeholder key such as `none`) would change ordinary output. */
export const MIN_SECRET_LENGTH = 8;

const registered = new Set<string>();
/** Counts registrations, so a redactor knows when its patterns are stale. */
let version = 0;

/** Make the values known to the launch's redactor. A value that is not a
 * string of at least eight characters is ignored, so a caller passes what
 * it read as is. */
export function registerRunSecret(...values: unknown[]): void {
  for (const value of values) {
    if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH || registered.has(value)) continue;
    registered.add(value);
    version += 1;
  }
}

/** The value, registered: for a secret made in an initializer. */
export function asRunSecret(value: string): string {
  registerRunSecret(value);
  return value;
}

/** Register the credentials of a URL's query (src/secret-redaction.ts). */
export function registerUrlSecrets(url: string | undefined): void {
  if (url === undefined) return;
  try { registerRunSecret(...queryCredentials(new URL(url).search)); } catch { /* not a URL: no query */ }
}

/** The values of the secret variables in an environment: the wide name
 * rule (`isSecretEnvName`), because a value is only removed from output. */
export function environmentSecrets(environment: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH && isSecretEnvName(name)) secrets.push(value);
  }
  return secrets;
}

/** Register every credential variable of the environment a child is started
 * with. Called by the spawn functions, so no launch path can skip it. */
export function registerChildEnvironment(environment: Record<string, string | undefined> | undefined): void {
  if (environment !== undefined) registerRunSecret(...environmentSecrets(environment));
}

/** Every value registered so far. */
export function registeredRunSecrets(): string[] {
  return [...registered];
}

/** Test seam: forget every registered value. */
export function resetRunSecretsForTests(): void {
  registered.clear();
  version += 1;
}

/**
 * A redactor for `base` and every registered value. It reads the set on
 * each use, so a value registered after the redactor was made (the spawn
 * registers the child's environment after the events files are opened) is
 * removed from everything written afterward.
 */
export function runSecretRedactor(base: readonly (string | undefined | null)[] = []): SecretRedactor {
  let built = -1;
  let current = secretRedactor([]);
  const now = (): SecretRedactor => {
    if (built !== version) {
      current = secretRedactor([...base, ...registered]);
      built = version;
    }
    return current;
  };
  return {
    get active() { return now().active; },
    text: (value) => now().text(value),
    headers: (value) => now().headers(value),
    stream: (body) => now().stream(body),
    pieces(): SecretPieces {
      let from = now();
      let inner = from.pieces();
      return {
        push(chunk) {
          const next = now();
          if (next === from) return inner.push(chunk);
          // New patterns: the bytes the old reader held are read again
          // with them, as they arrived. Ending the old reader would
          // replace a held shorter secret and send the rest of a longer
          // one on unmasked (review a34).
          const held = inner.release();
          from = next;
          inner = next.pieces();
          return inner.push(Buffer.concat([held, chunk]));
        },
        end: () => inner.end(),
        release: () => inner.release(),
        get pending() { return inner.pending; },
      };
    },
  };
}

/** Registered secrets removed from one line of codemux's own output. */
export function withoutRunSecrets(text: string): string {
  return processRedactor.text(text);
}

const processRedactor = runSecretRedactor();

let stderrGuarded = false;

/**
 * Remove registered secrets from what this process writes to stderr:
 * `console.error`, `console.warn`, and `process.stderr.write`. Installed
 * once by the command line entry, before any launch. A child that inherits
 * the terminal (a TUI) writes to it directly and is not read here.
 */
export function guardStderr(): void {
  if (stderrGuarded) return;
  stderrGuarded = true;
  guardConsole(console);
  guardWrites(process.stderr);
}

/** Remove registered secrets from the arguments of `target.error` and
 * `target.warn`: a string, and an Error whose stack (or message) holds
 * one, which is then printed as that text. Any other value passes as is. */
export function guardConsole(target: Pick<Console, "error" | "warn">): void {
  const clean = (value: unknown): unknown => typeof value === "string" ? processRedactor.text(value)
    : value instanceof Error && processRedactor.active && processRedactor.text(`${value.stack ?? value.message}`) !== `${value.stack ?? value.message}`
      ? processRedactor.text(`${value.stack ?? value.message}`) : value;
  for (const method of ["error", "warn"] as const) {
    const original = target[method].bind(target);
    target[method] = (...values: unknown[]): void => original(...values.map(clean));
  }
}

let sessionOutputGuarded = false;

/**
 * Remove registered secrets from the event lines a session writes to
 * stdout. Installed once by the session command, before any driver
 * exists, so every driver's writer passes through it: a tool result that
 * prints the child's environment reaches the caller without the token.
 */
export function guardSessionOutput(): void {
  if (sessionOutputGuarded) return;
  sessionOutputGuarded = true;
  guardWrites(process.stdout);
}

/** How long the end of a write that could start a secret waits for the
 * next write before it is written as it is. */
export const GUARDED_WRITE_HOLD_MS = 100;

const guardedFlushes: (() => void)[] = [];

/** Write what the guarded streams keep back. Runs at exit. */
export function flushGuardedWrites(): void {
  for (const flush of guardedFlushes) flush();
}

/**
 * Pass every write of `stream` through one reader that keeps state between
 * writes, as the events files do, so a secret split across two writes is
 * removed. Invariants:
 *
 * - Bytes are kept back only when the end of a write is the start of a
 *   registered secret. Everything before that point is written at once.
 * - Kept bytes are written with the next write, after GUARDED_WRITE_HOLD_MS
 *   without one, or at exit, whichever is first. A prompt or a line that
 *   ends like the start of a secret is therefore late by that time at most.
 *   A secret whose two parts are written further apart is not removed.
 */
export function guardWrites(stream: Pick<NodeJS.WriteStream, "write">): void {
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  const reader = processRedactor.pieces();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const flush = (): void => {
    disarm();
    const rest = reader.end();
    if (rest.length > 0) write(rest);
  };
  if (guardedFlushes.length === 0) process.on("exit", flushGuardedWrites);
  guardedFlushes.push(flush);
  stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    const text = typeof chunk === "string";
    if (!text && !(chunk instanceof Uint8Array)) return write(chunk, ...rest);
    if (!processRedactor.active && reader.pending === 0) return write(chunk, ...rest);
    const encoding = text && typeof rest[0] === "string" ? rest[0] as BufferEncoding : "utf8";
    const clean = reader.push(text ? Buffer.from(chunk, encoding) : chunk);
    disarm();
    if (reader.pending > 0) {
      timer = setTimeout(flush, GUARDED_WRITE_HOLD_MS);
      // The exit handler writes the rest: the timer never keeps the process.
      timer.unref?.();
    }
    const callbacks = rest.filter((argument) => typeof argument === "function");
    if (clean.length === 0 && callbacks.length === 0) return true;
    // A string stays a string. The kept part starts at the first byte of a
    // secret, which is the first byte of a character.
    return write(text && encoding === "utf8" ? clean.toString("utf8") : clean, ...callbacks);
  }) as typeof stream.write;
}
