import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakeBinaryEnv, runCli } from "./cli.js";
import { FAKE } from "./session-cli.js";

/** Made up. No provider ever issued it. */
export const TOKEN = "made-up-token-for-tests-0123456789";

/** An operator HOME with a token file, and a fake claude and scode that
 * record outside HOME what they were given. */
export function tokenFixture(options: {
  token?: string | null; mode?: number; session?: boolean; answer?: string; exit?: number; keepEnv?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "long-lived-login-")));
  const home = join(root, "home");
  const records = join(root, "records");
  const work = join(home, "work");
  const tokenPath = join(home, ".config", "codemux", "claude-token");
  for (const dir of [records, work, dirname(tokenPath)]) mkdirSync(dir, { recursive: true });
  if (options.token !== null) {
    writeFileSync(tokenPath, options.token ?? `${TOKEN}\n`);
    chmodSync(tokenPath, options.mode ?? 0o600);
  }
  const record = `printf '%s' "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" > '${records}/token'; printf '%s\\n' "$@" > '${records}/claude-argv'
printf '%s' "\${ANTHROPIC_AUTH_TOKEN-unset}" > '${records}/gateway'; printf '%s' "\${CLAUDE_CONFIG_DIR-}" > '${records}/config-dir'
[ -n "$CLAUDE_CONFIG_DIR" ] && ls -a "$CLAUDE_CONFIG_DIR" > '${records}/config-entries'`;
  const answer = options.answer ?? JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK" });
  const fake = createFakeBinaryEnv({
    claude: `if [ "$1" = "--version" ]; then printf '2.1.337 (Claude Code)\\n'; exit 0; fi
${record}
${options.session ? `exec bun '${FAKE}' "$@"` : `cat >/dev/null; printf '%s\\n' '${answer}'; exit ${options.exit ?? 0}`}`,
    scode: `if [ "$1" = "--help" ]; then printf 'Usage: scode\\n${options.keepEnv === false ? "" : "  --keep-env NAMES\\n"}'; exit 0; fi
printf '%s\\n' "$@" > '${records}/scode-argv'
while [ "$1" != "--" ]; do shift; done; shift; exec "$@"`,
  }, "0.8.1"); // what macOS needs while a token file exists
  const env = { ...fake.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local/state"),
    CODEMUX_TEST_LEDGER: join(home, "calls.jsonl") };
  const read = (name: string): string | null => existsSync(join(records, name)) ? readFileSync(join(records, name), "utf8") : null;
  return {
    root, home, work, tokenPath, env, read,
    lines: (name: string): string[] => read(name)?.split("\n") ?? [],
    run: (args: string[] = [], extra: Record<string, string> = {}, agent = "claude") =>
      runCli(["run", "-a", agent, "--cwd", work, "-p", "hello", ...args], { ...env, ...extra }),
    /** Every file under HOME, except the token file, that holds the token. */
    leaks(): string[] {
      const found: string[] = [];
      const visit = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          const stat = statSync(path, { throwIfNoEntry: false });
          if (stat?.isDirectory()) visit(path);
          else if (stat?.isFile() && path !== tokenPath && readFileSync(path, "utf8").includes(TOKEN)) found.push(path);
        }
      };
      visit(home);
      return found;
    },
    cleanup(): void { fake.cleanup(); rmSync(root, { recursive: true, force: true }); },
  };
}
