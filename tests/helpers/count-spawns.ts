// A preload for a codemux under test: writes each program codemux itself
// starts to the file LAUNCH_SPAWNS names, one per line. node:child_process
// starts its programs through the same Bun functions.
import { appendFileSync } from "node:fs";

const file = process.env.LAUNCH_SPAWNS!;
const note = (first: unknown): void => {
  const command = Array.isArray(first) ? first as string[] : (first as { cmd: string[] }).cmd;
  appendFileSync(file, `${command.slice(0, 2).join(" ")}\n`);
};
const { spawn, spawnSync } = Bun;
Bun.spawn = ((...args: unknown[]) => { note(args[0]); return (spawn as (...inner: unknown[]) => unknown)(...args); }) as typeof Bun.spawn;
Bun.spawnSync = ((...args: unknown[]) => { note(args[0]); return (spawnSync as (...inner: unknown[]) => unknown)(...args); }) as typeof Bun.spawnSync;
