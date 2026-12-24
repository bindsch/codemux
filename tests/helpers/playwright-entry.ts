import { filteredServerCommand } from "../../src/playwright-code-filter.js";

/** A Playwright server entry as the server itself is started: the
 * server's own command and arguments, and whether codemux's tool filter
 * is in front of it (src/playwright-code-filter.ts). Below `--auto
 * medium` an entry's command is the filter, and the server's command is
 * the tail of its arguments. */
export function ownServerEntry<T extends { command: string; args?: string[] }>(entry: T): T & { args: string[]; filtered: boolean } {
  const own = filteredServerCommand([entry.command, ...(entry.args ?? [])]);
  return own === null
    ? { ...entry, args: entry.args ?? [], filtered: false }
    : { ...entry, command: own[0]!, args: own.slice(1), filtered: true };
}
