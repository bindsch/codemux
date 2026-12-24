// `codemux doctor` warns about a stale plaintext Claude login on macOS: a
// `.credentials.json` with an expired access token and an empty refresh
// token. It reads the shape and the expiry only, prints no token, and
// leaves the file where it is.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { staleClaudePlaintextLogin, stalePlaintextLoginRow } from "../src/claude-plaintext-login.js";
import { getDefaultConfig } from "../src/config.js";
import type { EnvironmentRow } from "../src/doctor-model.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";
import { cleanupFixtureHomes, fakeScodeHelp, fixtureHome, runDoctor } from "./helpers/doctor.js";

const homes: string[] = [];
afterAll(() => cleanupFixtureHomes(homes));
const NOW = 1_800_000_000_000;
const ACCESS = "synthetic-access-token-value", REFRESH = "synthetic-refresh-token-value";
const file = (oauth: unknown): string => JSON.stringify({ claudeAiOauth: oauth });
const stale = file({ accessToken: ACCESS, refreshToken: "", expiresAt: NOW - 1 });
const home = (body: string | null, relative = ".claude/.credentials.json"): string =>
  fixtureHome(body === null ? {} : { [relative]: body }, homes);

test("an expired access token with an empty refresh token is stale on macOS only", () => {
  for (const refreshToken of ["", "   ", null, undefined]) {
    const dir = home(file({ accessToken: ACCESS, refreshToken, expiresAt: NOW - 1 }));
    expect(staleClaudePlaintextLogin(dir, {}, "darwin", NOW)).toEqual({ label: "~/.claude/.credentials.json" });
    expect(staleClaudePlaintextLogin(dir, {}, "linux", NOW)).toBeNull();
  }
});

test("a usable or unreadable file is not reported", () => {
  const cases: (string | null)[] = [
    null,
    file({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW - 1 }),
    file({ accessToken: ACCESS, refreshToken: "", expiresAt: NOW + 60_000 }),
    file({ accessToken: ACCESS, refreshToken: "" }),
    file({ accessToken: ACCESS, refreshToken: "", expiresAt: "soon" }),
    file({ accessToken: ACCESS, refreshToken: 7, expiresAt: NOW - 1 }),
    file("not an object"), "{}", "not json", "[]",
  ];
  for (const body of cases) expect(staleClaudePlaintextLogin(home(body), {}, "darwin", NOW)).toBeNull();
});

test("the file is looked up in the login directory Claude uses", () => {
  const dir = home(stale, "profile/.credentials.json");
  const profile = join(dir, "profile");
  expect(staleClaudePlaintextLogin(dir, {}, "darwin", NOW)).toBeNull();
  expect(staleClaudePlaintextLogin(dir, { CLAUDE_CONFIG_DIR: profile }, "darwin", NOW)).toEqual({ label: "~/profile/.credentials.json" });
  // The secure-storage selector wins, and an empty one selects ~/.claude.
  expect(staleClaudePlaintextLogin(dir, { CLAUDE_CONFIG_DIR: profile, CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, "darwin", NOW)).toBeNull();
  mkdirSync(join(dir, "elsewhere"));
  expect(staleClaudePlaintextLogin(dir, { CLAUDE_SECURESTORAGE_CONFIG_DIR: profile }, "darwin", NOW)).not.toBeNull();
});

test("the row is a warning whose remedy is the trash, and it carries no token", () => {
  const row = stalePlaintextLoginRow({ label: "~/.claude/.credentials.json" });
  expect(row.severity).toBe("warn");
  expect(row.state).toBe("stale-plaintext-login");
  expect(row.remedy).toBe("move ~/.claude/.credentials.json to the trash");
  expect(row.detail).toContain("expired access token and no refresh token");
  expect(row.detail).toContain("Keychain");
});

for (const platform of ["darwin", "linux"] as const) {
  test(`doctor on ${platform} ${platform === "darwin" ? "warns and leaves the file" : "adds no row"}`, async () => {
    const previous = Object.getOwnPropertyDescriptor(process, "platform")!;
    const fake = createFakeBinaryEnv({ scode: fakeScodeHelp(), claude: "printf '2.1.300 (Claude Code)\\n'" });
    const body = file({ accessToken: ACCESS, refreshToken: "", expiresAt: 1 });
    const staleHome = home(body), healthyHome = home(file({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 1 }));
    try {
      Object.defineProperty(process, "platform", { value: platform });
      const run = async (dir: string, format: string) => runDoctor(["--only", "claude", "--format", format],
        { path: fake.env.PATH!, home: dir, config: { ...getDefaultConfig(), quota: false } });
      const json = await run(staleHome, "json");
      const row = (JSON.parse(json.output) as { environment: Record<string, EnvironmentRow> }).environment.claudePlaintextLogin;
      const text = await run(staleHome, "text");
      if (platform === "darwin") {
        expect(row).toEqual(stalePlaintextLoginRow({ label: "~/.claude/.credentials.json" }));
        expect(text.output).toContain("claudePlaintextLogin: stale-plaintext-login");
        expect(text.output).toContain("remedy: move ~/.claude/.credentials.json to the trash");
      } else {
        expect(row).toBeUndefined();
        expect(text.output).not.toContain("claudePlaintextLogin");
      }
      for (const output of [json, text]) {
        expect(output.output + output.errors).not.toContain(ACCESS);
      }
      const healthy = await run(healthyHome, "json");
      expect((JSON.parse(healthy.output) as { environment: Record<string, unknown> }).environment.claudePlaintextLogin).toBeUndefined();
      expect(healthy.output).not.toContain(REFRESH);
      // Never deleted, never rewritten.
      expect(readFileSync(join(staleHome, ".claude/.credentials.json"), "utf8")).toBe(body);
    } finally {
      Object.defineProperty(process, "platform", previous);
      fake.cleanup();
    }
  }, 60_000);
}
