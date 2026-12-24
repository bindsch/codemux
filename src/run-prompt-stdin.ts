import { UsageRefusalError } from "./validation.js";

/** An empty, oversized, malformed, or ambiguous prompt is usage (exit 64).
 * A stdin producer that stalls past --timeout is a runtime error (exit 1). */
export const promptRefusal = (message: string): UsageRefusalError =>
  new UsageRefusalError(message);

/**
 * Reads a `-f -` prompt from stdin, bounded by the same limit as a prompt
 * file, decoded with the same fatal UTF-8 decoder: the two prompt paths
 * are advertised as equivalents, so malformed bytes are an error either
 * way, never replacement characters that silently change the prompt. The
 * read is also bounded by the run's `--timeout`: a blocking read has no
 * deadline of its own, so a pipe whose producer stalls -- open, never
 * written, never closed -- would block past every timeout the run itself
 * honors; the read now fails the run at the timeout instead. Stdin is not
 * argv, so the argv-prompt rules (NUL byte, 32 KiB cap for harnesses that
 * pass the prompt as an argument) apply later, unchanged, at adapter
 * validation. A terminal stdin is refused rather than read: this is a
 * non-interactive command, and a read with no writer would hang until the
 * run's timeout.
 */
export async function readStdinPrompt(
  maxBytes: number,
  timeoutMs: number
): Promise<string> {
  if (process.stdin.isTTY) {
    throw promptRefusal("-f - reads the prompt from stdin, but stdin is a terminal; pipe the prompt instead");
  }
  const stdin = process.stdin;
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("error", onError);
      // Dropped either way: on failure an unread pipe must not hold the
      // process open, and on success EOF has already closed it.
      stdin.destroy();
      if (error !== null) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(
        new Error(
          "-f - read no complete prompt from stdin before --timeout elapsed; " +
            "a stalled prompt producer fails the run instead of hanging it"
        )
      );
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(
          promptRefusal(
            `-f - prompt exceeds the ${maxBytes}-byte limit (stdin is not argv, but the bound still applies)`
          )
        );
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => finish(null);
    const onError = (error: Error): void => finish(error);
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
  });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks)
    );
  } catch {
    throw promptRefusal("-f - prompt must contain valid UTF-8");
  }
}
