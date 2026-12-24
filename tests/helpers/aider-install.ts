/**
 * A synthetic aider install: a directory with an `aider` console script
 * whose first line names the machine's python3, as pip and uv write it.
 * The adapter reads that line to start aider's isolated entry point
 * (src/aider-launcher.ts). Nothing here runs aider.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PYTHON = Bun.which("python3");

export interface FakeAiderInstall { home: string; path: string; interpreter: string; root: string }

function create(firstLines?: (interpreter: string) => string): FakeAiderInstall {
  // Outside the repository: a test whose working directory is the repository
  // must not find the install inside it (the launcher refuses such an install).
  const parent = join(tmpdir(), "codemux-aider-launcher");
  mkdirSync(parent, { recursive: true });
  const root = realpathSync(mkdtempSync(join(parent, "install-")));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "home"));
  // Without a python3 on this machine, a placeholder file stands for the interpreter.
  const interpreter = PYTHON ?? join(root, "bin", "python3");
  if (PYTHON === null) writeFileSync(interpreter, "");
  writeFileSync(join(root, "bin", "aider"), `${firstLines?.(interpreter) ?? `#!${interpreter}`}\nimport sys\nsys.exit(0)\n`);
  chmodSync(join(root, "bin", "aider"), 0o755);
  return { home: join(root, "home"), path: join(root, "bin"), interpreter, root };
}

/** Runs `run` with an install that is removed afterward. `firstLines`
 * replaces the script's interpreter line. */
export function fakeAiderInstall<T>(run: (install: FakeAiderInstall) => T, firstLines?: (interpreter: string) => string): T {
  const install = create(firstLines);
  try { return run(install); } finally { rmSync(install.root, { recursive: true, force: true }); }
}

let shared: FakeAiderInstall | null = null;

/** The adapter environment of one install kept for the test process. */
export function aiderInstallEnvironment(): { HOME: string; PATH: string } {
  // Another test file may have removed the parent directory since the install was made.
  if (shared === null || !existsSync(join(shared.path, "aider"))) {
    const install = shared = create();
    process.once("exit", () => rmSync(install.root, { recursive: true, force: true }));
  }
  return { HOME: shared.home, PATH: shared.path };
}
