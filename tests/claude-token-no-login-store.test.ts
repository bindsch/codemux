// A Claude launch whose child receives a token or an API key must not share
// the operator's Keychain login: no login-store grant, no Keychain path, no
// refresh-lock path, no `.credentials.json` grant, on run, check, session
// and tui, hermetic or not, even with the login-store opt-in set.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { runSessionCommand } from "./helpers/session-command.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-token-login-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const claude = `case "$1" in --version) printf '2.1.317\\n'; exit 0;; esac\nexit 99`;
const binaries = { claude, scode: "exit 99" };
const LOGIN_ARGUMENT = /Keychains|com\.apple\.security|oauth_refresh|\.credentials\.json|\.claude\.lock$/;

/** The scode arguments before the harness command. */
const sandboxArguments = (stdout: string): string[] => {
  const argv = stdout.trimEnd().split("\n");
  return argv.slice(0, argv.indexOf("--"));
};

function environment(name: string): { cwd: string; env: Record<string, string> } {
  const home = join(root, name), cwd = join(home, "project");
  for (const dir of [cwd, join(cwd, ".git"), join(home, "Library/Keychains"), join(home, "Library/Preferences"),
    join(home, ".claude"), join(home, ".config/codemux")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "Library/Preferences/com.apple.security.plist"), "synthetic preferences");
  writeFileSync(join(home, ".claude/.credentials.json"), "{}");
  // The opt-in is set in the user configuration as well as on the command line.
  writeFileSync(join(home, ".config/codemux/config.yaml"), "sandboxLoginStore: true\n");
  return { cwd, env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
    ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "", CLAUDE_CODE_OAUTH_TOKEN: "" } };
}

const CREDENTIALS: [name: string, flags: string[]][] = [
  ["CLAUDE_CODE_OAUTH_TOKEN", []],
  ["ANTHROPIC_API_KEY", []],
  // Not on Claude's allowlist: it reaches the child only when named.
  ["ANTHROPIC_AUTH_TOKEN", ["--pass-env", "ANTHROPIC_AUTH_TOKEN"]],
];

// `tui` has no --hermetic. `check --hermetic` prints no single scode argv
// (it is refused with --print-sandbox): its probes are run and session
// launches, which the hermetic run and session rows cover.
const MODES: [mode: "run" | "check" | "session" | "tui", hermetic: boolean][] = [
  ["run", false], ["run", true], ["check", false], ["session", false], ["session", true], ["tui", false],
];

describe.each(MODES)("%s, hermetic %p", (mode, hermetic) => {
  {
    const launch = async (name: string, credential: Record<string, string>, extra: readonly string[]) => {
      const { cwd, env } = environment(`${mode}-${hermetic}-${name}`);
      const fake = createFakeBinaryEnv(binaries, "0.6.11");
      const flags = ["-a", "claude", "--sandbox-login-store", "--cwd", cwd, "--print-sandbox", "--no-quota-gate", ...(hermetic ? ["--hermetic"] : []), ...extra];
      try {
        return mode === "session"
          ? await runSessionCommand(flags, binaries, { env: { ...env, ...credential }, scodeVersion: "0.6.11" })
          : await runCli([mode, ...flags, ...(mode === "run" ? ["-p", "unused"] : [])], { ...fake.env, ...env, ...credential },
            { cwd });
      } finally { fake.cleanup(); }
    };

    test("the login-store opt-in alone requests the grant", async () => {
      const result = await launch("control", {}, []);
      expect(result.exitCode, result.stderr).toBe(0);
      const argv = sandboxArguments(result.stdout);
      expect(argv).toContain("--login-store");
      expect(argv).not.toContain("--no-login-store");
    });

    test.each(CREDENTIALS)("%s in the child's environment withholds every login grant", async (name, flags) => {
      const result = await launch(name, { [name]: "synthetic-credential" }, flags);
      expect(result.exitCode, result.stderr).toBe(0);
      const argv = sandboxArguments(result.stdout);
      expect(argv).toContain("--no-login-store");
      expect(argv).not.toContain("--login-store");
      expect(argv.filter((argument) => LOGIN_ARGUMENT.test(argument))).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain("synthetic-credential");
    });
  }
});

test("the two launches a print cannot show are refused, not silently different", async () => {
  const { cwd, env } = environment("refused");
  const fake = createFakeBinaryEnv(binaries, "0.6.11");
  try {
    const check = await runCli(["check", "-a", "claude", "--hermetic", "--print-sandbox", "--no-quota-gate"], { ...fake.env, ...env }, { cwd });
    expect(check.exitCode).toBe(64);
    expect(check.stderr).toContain("--print-sandbox supports the plain probe only");
    const tui = await runCli(["tui", "-a", "claude", "--hermetic", "--cwd", cwd, "--print-sandbox"], { ...fake.env, ...env }, { cwd });
    expect(tui.stderr).toContain("unknown option '--hermetic'");
  } finally { fake.cleanup(); }
});

// The macOS grant list itself, which the print-only launches above cannot
// show on another platform: the same four inputs, with every scode feature on.
function onMac<T>(body: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  try { return body(); } finally { Object.defineProperty(process, "platform", descriptor); }
}

describe.each([
  ["a plain launch", {}],
  ["a private configuration directory", { CLAUDE_CONFIG_DIR: join(root, "private-config"), CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }],
] as const)("macOS grants for %s", (_label, selection) => {
  const { env } = environment(`darwin-${Object.keys(selection).length}`);
  const build = (credential: Record<string, string>, options: SandboxOptions = {}) => onMac(() =>
    buildScodeCommand(["/bin/echo", "synthetic"], undefined, "low", { agentId: "claude", loginStore: true, ...options }, "scode",
      { ...env, ...selection, ...credential }, true, true, true, "darwin"));
  const loginArguments = (argv: string[]) => sandboxArguments(argv.join("\n")).filter((argument) => LOGIN_ARGUMENT.test(argument));

  test("without a credential the opt-in grants the Keychain, the locks and the plaintext file", () => {
    const argv = build({});
    expect(argv).toContain("--login-store");
    const granted = loginArguments(argv);
    for (const part of ["Library/Keychains", "com.apple.security.plist", ".oauth_refresh.lock", ".oauth_refresh.lock.owner",
      ".claude.lock", ".credentials.json"]) expect(granted.some((path) => path.endsWith(part))).toBe(true);
  });

  test.each(CREDENTIALS)("%s grants none of them", (name) => {
    const argv = build({ [name]: "synthetic-credential" });
    expect(argv).toContain("--no-login-store");
    expect(loginArguments(argv)).toEqual([]);
    for (const flag of ["--allow-staged", "--allow-ro"]) expect(argv).not.toContain(flag);
  });

  test("a credential the scrub removes is not delivered, so the grant stays", () => {
    expect(build({ ANTHROPIC_API_KEY: "synthetic-credential" }, { scrubEnv: true })).toContain("--login-store");
    expect(build({ ANTHROPIC_API_KEY: "synthetic-credential" }, { scrubEnv: true, keepEnv: ["ANTHROPIC_API_KEY"] }))
      .toContain("--no-login-store");
  });
});
