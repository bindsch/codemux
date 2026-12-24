import { writeSync } from "node:fs";

/** One write of part of a buffer; returns the bytes written. */
export type PartialWrite = (descriptor: number, bytes: Uint8Array, offset: number, length: number) => number;

/** Writes all of `text` (a string as UTF-8, or bytes as they are) to
 * `descriptor`. One write may take fewer bytes than it was given, so the
 * rest is written again until none is left. `write` is a test seam. */
export function writeAllSync(descriptor: number, text: string | Uint8Array, write: PartialWrite = writeSync): void {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  for (let offset = 0; offset < bytes.length;) {
    const written = write(descriptor, bytes, offset, bytes.length - offset);
    if (!Number.isInteger(written) || written <= 0) throw new Error("a file write took no bytes");
    offset += written;
  }
}
