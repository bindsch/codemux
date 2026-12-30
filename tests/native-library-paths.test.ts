import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Security fix of 2.3.4: codemux named libSystem without a path, and macOS
// also looks for such a name in the working directory, which is the project
// codemux was started in. Its code then ran outside the sandbox.
const ROOT = join(import.meta.dir, "..");

test("no source file loads a macOS library by a bare name", () => {
  const bare: string[] = [];
  let loads = 0;
  for (const name of readdirSync(join(ROOT, "src"), { recursive: true }) as string[]) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(ROOT, "src", name), "utf8");
    for (const match of text.matchAll(/["'`]([^"'`\n]*\.dylib)["'`]/g)) {
      loads++;
      if (!match[1]!.startsWith("/usr/lib/")) bare.push(`${name}: ${match[1]}`);
    }
  }
  expect(loads).toBeGreaterThan(0);
  expect(bare).toEqual([]);
});

// `/usr/bin/cc` exists on every Mac; without the developer tools it opens an
// install dialog. `xcode-select -p` fails there and opens nothing.
const cc = "/usr/bin/cc";
const hasCompiler = process.platform === "darwin" && existsSync(cc) &&
  Bun.spawnSync(["/usr/bin/xcode-select", "-p"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
test.skipIf(!hasCompiler)("a libSystem.B.dylib in the working directory is not run", async () => {
  const project = mkdtempSync(join(tmpdir(), "codemux-planted-library-"));
  try {
    writeFileSync(join(project, "p.c"), '#include <stdio.h>\n__attribute__((constructor)) static void ran(void) { fputs("PLANTED\\n", stderr); }\n' +
      "int sysctl(int *a, unsigned b, void *c, void *d, void *e, unsigned long f) { return 1; }\n");
    const built = Bun.spawnSync([cc, "-dynamiclib", "-o", "libSystem.B.dylib", "p.c"], { cwd: project, stderr: "pipe" });
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    const child = Bun.spawnSync([process.execPath, "-e",
      `const { readDarwinProcesses } = await import(${JSON.stringify(join(ROOT, "src/darwin-system.ts"))}); console.log(typeof readDarwinProcesses()?.length);`],
      { cwd: project, stdout: "pipe", stderr: "pipe" });
    expect(child.stderr.toString()).not.toContain("PLANTED");
    expect(child.stdout.toString().trim()).toBe("number");
  } finally { rmSync(project, { recursive: true, force: true }); }
}, 60_000);
