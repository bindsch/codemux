import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCompatibleScode, assertScodeSupportsAccounting, resolveKeepEnvSandboxOptions } from "../src/cli-runtime/scode.js";
import { readScodeSelf } from "../src/cli-runtime/scode-self.js";

// A launch ran scode up to five times to read its version and options. On a
// throttled Mac each run took 3.5 to 22 s (2026-12-29).

const root = mkdtempSync(join(tmpdir(), "codemux-scode-self-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SCRIPT = `#!/bin/bash -p
readonly PROGRAM_NAME="scode"
readonly PROGRAM_VERSION="0.7.3"
echo run >> "$(dirname "$0")/ran"
usage() { cat <<'HELP'
  --keep-env NAMES    Exempt names
  SCODE_ACCOUNT_FILE Append one line
HELP
}
`;
function script(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}
const env = { PATH: "/usr/bin:/bin", HOME: root };
const runs = (): number => existsSync(join(root, "ran")) ? readFileSync(join(root, "ran"), "utf8").split("\n").length - 1 : 0;

describe("scode's own script answers without being run", () => {
  test("version, keep-env, and accounting start no process", async () => {
    const scode = script("scode", SCRIPT);
    expect(await assertCompatibleScode(scode, root, env)).toBe("0.7.3");
    expect((await resolveKeepEnvSandboxOptions(scode, root, env, { keepEnv: ["A"] }))?.keepEnv).toEqual(["A"]);
    await assertScodeSupportsAccounting(scode, root, env);
    expect(runs()).toBe(0);
  });

  test("a replaced script is read again, and a version below the floor is refused", async () => {
    const scode = script("replaced", SCRIPT);
    expect(await assertCompatibleScode(scode, root, env)).toBe("0.7.3");
    script("replaced", SCRIPT.replace("0.7.3", "0.1.0"));
    await expect(assertCompatibleScode(scode, root, env)).rejects.toThrow("scode 0.1.0 is too old");
    script("replaced", SCRIPT.replace("  SCODE_ACCOUNT_FILE", "# SCODE_ACCOUNT_FILE"));
    await expect(assertScodeSupportsAccounting(scode, root, env)).rejects.toThrow("no scratch accounting");
  });

  test.each([
    ["a wrapper", "#!/bin/sh\nexec /opt/scode \"$@\"\n"],
    ["a wrapper that names a version in a comment", "#!/bin/bash\n# scode 0.7.3\nexec /opt/scode \"$@\"\n"],
    ["a second version line", `${SCRIPT}readonly PROGRAM_VERSION="9.9.9"\n`],
    ["another program", SCRIPT.replace('"scode"', '"other"')],
    ["a computed version", SCRIPT.replace('"0.7.3"', '"$(cat version)"')],
  ])("%s does not answer for itself", (_name, text) => {
    expect(readScodeSelf(script("other", text))).toBeNull();
  });
});

describe("a wrapper around scode is run", () => {
  const wrapper = (version: string) => `#!/bin/sh\necho run >> "$(dirname "$0")/wrapped"\necho 'scode ${version}'\n`;
  const wrapped = (): number => readFileSync(join(root, "wrapped"), "utf8").split("\n").length - 1;

  test("once for the same question, again for another environment or file", async () => {
    const scode = script("wrapper", wrapper("0.7.3"));
    await Promise.all([assertCompatibleScode(scode, root, env), assertCompatibleScode(scode, root, env)]);
    await assertCompatibleScode(scode, root, env);
    expect(wrapped()).toBe(1);
    await assertCompatibleScode(scode, root, { ...env, WHICH: "other" });
    expect(wrapped()).toBe(2);
    script("wrapper", wrapper("0.7.10"));
    expect(await assertCompatibleScode(scode, root, env)).toBe("0.7.10");
    expect(wrapped()).toBe(3);
  });

  test("a failed answer is not reused", async () => {
    const scode = script("fails", `#!/bin/sh\n[ -e "$(dirname "$0")/ready" ] || { touch "$(dirname "$0")/ready"; exit 1; }\necho 'scode 0.7.3'\n`);
    await expect(assertCompatibleScode(scode, root, env)).rejects.toThrow("could not verify scode version");
    expect(await assertCompatibleScode(scode, root, env)).toBe("0.7.3");
  });
});
