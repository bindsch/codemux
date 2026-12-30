/**
 * The machine check's login rows over fixture credential stores (audit
 * report D, section 2) and its usage rows over a fake usagemux (D5, D6,
 * D12): every state a credential file can produce, the quota verdicts the
 * gate itself computes, and the per-client timeouts the queries carry.
 * In process, controlled environment, fixture HOMEs — never the host's.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { windowLine } from "../src/doctor-harness-row.js";
import { fakeScodeHelp, fakeUsagemux, fixtureHome, readPathMarker, runDoctor } from "./helpers/doctor.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";

const homes: string[] = [];
afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const MINUTE = 60_000;
const claudeMirror = (expiresAt: number): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: "fixture-token", expiresAt } });

const KIMI_STORE = ".kimi-code/credentials/kimi-code.json";
const KIMI_LABEL = "~/.kimi-code/credentials/kimi-code.json";
const kimiStore = (fields: Record<string, unknown>): string => JSON.stringify(fields);
/** Epoch seconds `offsetMs` from now, kimi's own expiry unit. */
const seconds = (offsetMs: number): number => Math.floor((Date.now() + offsetMs) / 1_000);

const greenBase = (extra: Record<string, string> = {}): Record<string, string> => ({
  scode: fakeScodeHelp(),
  usagemux: fakeUsagemux(),
  ...extra,
});

describe("doctor login rows over fixture stores", () => {
  test.each([
    // claude: the Keychain credential's on-disk mirror, expiry epoch ms.
    [
      "claude",
      { ".claude/.credentials.json": claudeMirror(Date.now() + 30 * MINUTE) },
      {},
      "logged-in (~/.claude/.credentials.json)",
      "| OK |",
      0,
    ],
    [
      "claude",
      { ".claude/.credentials.json": claudeMirror(Date.now() - 30 * MINUTE) },
      {},
      process.platform === "darwin" ? "unknown (macOS Keychain)" : "expired (~/.claude/.credentials.json)",
      process.platform === "darwin" ? "| LOGIN-UNKNOWN |" : "| LOGIN-EXPIRED |",
      process.platform === "darwin" ? 0 : 1,
    ],
    [
      "claude",
      {},
      {},
      process.platform === "darwin" ? "unknown (macOS Keychain)" : "unknown (~/.claude/.credentials.json)",
      "| LOGIN-UNKNOWN |",
      0,
    ],
    // codex: auth.json (auth_mode, refresh-token presence) or an API key.
    [
      "codex",
      { ".codex/auth.json": '{"auth_mode":"chatgpt","tokens":{"refresh_token":"present"}}' },
      {},
      "logged-in (~/.codex/auth.json)",
      "refresh token present",
      0,
    ],
    ["codex", {}, { CODEX_API_KEY: "synthetic-key" }, "logged-in (CODEX_API_KEY)", "| OK |", 0],
    ["codex", {}, {}, "unknown (~/.codex/auth.json)", "| LOGIN-UNKNOWN |", 0],
    // A parseable but tokenless auth.json is no login (review round 42).
    ["codex", { ".codex/auth.json": "{}" }, {}, "unknown (~/.codex/auth.json)", "| LOGIN-UNKNOWN |", 0],
    // A store that is not a bounded regular file is unknown, never read (review round 50).
    ["codex", { ".codex/auth.json/placeholder": "x" }, {}, "unknown (~/.codex/auth.json)", "| LOGIN-UNKNOWN |", 0],
    // A tokenless file with an environment key still logs codex in (review round 47).
    ["codex", { ".codex/auth.json": "{}" }, { CODEX_API_KEY: "synthetic-key" }, "logged-in (CODEX_API_KEY)", "| OK |", 0],
    ["codex", { ".codex/auth.json": '{"auth_mode":"apikey","OPENAI_API_KEY":"synthetic"}' }, {}, "logged-in (~/.codex/auth.json)", "| OK |", 0],
    // agy: the file token must be a regular, non-empty file (review round 44).
    ...["", "/placeholder"].map((suffix) => ["agy", { [`.gemini/antigravity-cli/antigravity-oauth-token${suffix}`]: suffix ? "x" : "" }, {},
      process.platform === "darwin" ? "unknown (macOS Keychain)" : "unknown (~/.gemini/antigravity-cli/antigravity-oauth-token)",
      "| LOGIN-UNKNOWN |", 0] as const),
    // kimi: the 15-minute token, epoch seconds.
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: seconds(10 * MINUTE), access_token: "a", refresh_token: "r" }) }, {}, `logged-in (${KIMI_LABEL})`, "| OK |", 0],
    // An aged-out access token beside a refresh token is a working login:
    // kimi renews the token on its next run (2026-11-05: doctor reported a
    // working kimi login as LOGIN-EXPIRED 15 minutes after every run).
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: seconds(-10 * MINUTE), access_token: "a", refresh_token: "r" }) }, {}, `logged-in (${KIMI_LABEL}) refresh token present`, "| OK |", 0],
    // A refresh token alone is enough for kimi to obtain an access token.
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: seconds(10 * MINUTE), refresh_token: "r" }) }, {}, `logged-in (${KIMI_LABEL}) refresh token present`, "| OK |", 0],
    // Without a refresh token an aged-out access token is still not proof of
    // a lost login: no file store may report one, so the state is unknown.
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: seconds(-10 * MINUTE), access_token: "a", refresh_token: "" }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    // A decimal string and a millisecond expiry read like kimi's epoch seconds.
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: String(seconds(10 * MINUTE)), access_token: "a" }) }, {}, `logged-in (${KIMI_LABEL})`, "| OK |", 0],
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: Date.now() - 10 * MINUTE, access_token: "a" }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    // A refresh token logs kimi in whether or not the expiry is readable (review round 106).
    ["kimi", { [KIMI_STORE]: kimiStore({ refresh_token: "r" }) }, {}, `logged-in (${KIMI_LABEL}) refresh token present`, "| OK |", 0],
    ["kimi", { [KIMI_STORE]: kimiStore({ access_token: "a", refresh_token: "r" }) }, {}, `logged-in (${KIMI_LABEL}) refresh token present`, "no readable expiry; kimi renews it", 0],
    // An access token alone with no readable expiry is unknown; a hexadecimal or exponent string is not an expiry.
    ["kimi", { [KIMI_STORE]: kimiStore({ access_token: "a" }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: "0x7fffffffff", access_token: "a" }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: "9e12", access_token: "a" }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    // A store with an expiry and no token is no login.
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: seconds(10 * MINUTE) }) }, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    // Kimi 2.6 keeps the login in an env-scoped file beside an emptied kimi-code.json (2026-11-16:
    // doctor reported a working kimi as NO-LOGIN).
    ["kimi", { [KIMI_STORE]: kimiStore({ expires_at: 0, access_token: "", refresh_token: "" }),
      ".kimi-code/credentials/kimi-code-env-0a1b2c3d.json": kimiStore({ expires_at: seconds(-10 * MINUTE), access_token: "a", refresh_token: "r" }) },
      {}, "logged-in (~/.kimi-code/credentials/kimi-code-env-0a1b2c3d.json) refresh token present", "| OK |", 0],
    ["kimi", {}, {}, `unknown (${KIMI_LABEL})`, "| LOGIN-UNKNOWN |", 0],
    // zai: the key file, mode checked.
    ["zai", { ".zai": { body: "synthetic-key", mode: 0o600 } }, {}, "logged-in (~/.zai)", "| OK |", 0],
    [
      "zai",
      { ".zai": { body: "synthetic-key", mode: 0o644 } },
      {},
      "no-credential (~/.zai)",
      "| NO-LOGIN |",
      1,
    ],
    // cursor: the file store the sandbox needs.
    [
      "cursor",
      { ".cursor/auth.json": '{"github":{}}' },
      {},
      "logged-in (~/.cursor/auth.json)",
      "| OK |",
      0,
    ],
    [
      "cursor",
      { ".cursor/auth.json": '{"version":1}' },
      {},
      "unknown (~/.cursor/auth.json)",
      "| LOGIN-UNKNOWN |",
      0,
    ],
    // opencode: the data directory's auth.json.
    [
      "opencode",
      { ".local/share/opencode/auth.json": '{"github":{}}' },
      {},
      "logged-in (the opencode data directory's auth.json)",
      "| KNOWN-BREAK |",
      0,
    ],
    // qwen: a provider-key harness, env only.
    ["qwen", {}, { OPENAI_API_KEY: "synthetic-key" }, "logged-in (OPENAI_API_KEY)", "| OK |", 0],
  ])(
    "%s with %s reports %s",
    async (agent, files, env, loginCell, stateOrDetail, exit) => {
      // The binary each agent resolves: zai runs the claude binary, and
      // the cursor adapter's entry point is the standalone cursor-agent.
      const script = (reading: string): string =>
        `if [ "$1" = "--version" ]; then printf '${reading}\\n'; exit 0; fi`;
      const binaryByAgent: Record<string, Record<string, string>> = {
        agy: { agy: script("1.4.12") },
        claude: { claude: script("2.1.300 (Claude Code)") },
        zai: { claude: script("2.1.300 (Claude Code)") },
        codex: { codex: script("codex-cli 0.166.0") },
        kimi: { kimi: script("2.5.2") },
        cursor: { "cursor-agent": script("2026.11.05-86047df") },
        opencode: { opencode: script("1.19.5") },
        qwen: { qwen: script("0.6.2") },
      };
      const fake = createFakeBinaryEnv({ ...greenBase(), ...binaryByAgent[agent] });
      try {
        const result = await runDoctor(["--only", agent], {
          path: fake.env.PATH!,
          home: fixtureHome(files, homes),
          env,
        });
        expect(result.exitCode).toBe(exit);
        expect(result.output).toContain(loginCell);
        expect(result.output).toContain(stateOrDetail);
      } finally {
        fake.cleanup();
      }
    }
  );

  const kimiDoctor = async (credential: string) => {
    const fake = createFakeBinaryEnv({
      ...greenBase(),
      kimi: `if [ "$1" = "--version" ]; then printf '2.5.2\\n'; exit 0; fi`,
    });
    try {
      return await runDoctor(["--only", "kimi"], {
        path: fake.env.PATH!,
        home: fixtureHome({ ".kimi-code/credentials/kimi-code.json": credential }, homes),
      });
    } finally {
      fake.cleanup();
    }
  };

  test("an aged-out kimi access token beside a refresh token is a working login", async () => {
    const result = await kimiDoctor(kimiStore({ expires_at: seconds(-MINUTE), access_token: "a", refresh_token: "r" }));
    expect(result.output).toContain("logged-in (~/.kimi-code/credentials/kimi-code.json) refresh token present");
    expect(result.output).toContain("kimi renews it from the refresh token on its next run");
    expect(result.output).not.toContain("LOGIN-EXPIRED");
    expect(result.output).not.toContain("kimi login");
    expect(result.exitCode).toBe(0);
  });

  test("an expired kimi token is unknown, never an expired login", async () => {
    const result = await kimiDoctor(kimiStore({ expires_at: seconds(-MINUTE), access_token: "a" }));
    expect(result.output).toContain("| LOGIN-UNKNOWN |");
    expect(result.output).toContain("the store holds no refresh token");
    expect(result.output).toContain("only a kimi run can confirm it");
    expect(result.output).not.toContain("kimi login");
    expect(result.exitCode).toBe(0);
  });

  test("an emptied Kimi credential file is unknown, never a missing login", async () => {
    const result = await kimiDoctor(kimiStore({ expires_at: 0, access_token: "", refresh_token: "" }));
    expect(result.output).toContain("| LOGIN-UNKNOWN |");
    expect(result.output).toContain("Kimi credential file has empty access and refresh tokens");
    expect(result.output).not.toContain("NO-LOGIN");
    expect(result.output).not.toContain("kimi login");
    expect(result.exitCode).toBe(0);
  });

  test("a zai key file readable by others says chmod, not just no-login", async () => {
    const fake = createFakeBinaryEnv({
      ...greenBase(),
      claude: `if [ "$1" = "--version" ]; then printf '2.1.300 (Claude Code)\\n'; exit 0; fi`,
    });
    try {
      const result = await runDoctor(["--only", "zai"], {
        path: fake.env.PATH!,
        home: fixtureHome({ ".zai": { body: "synthetic-key", mode: 0o644 } }, homes),
      });
      expect(result.output).toContain("chmod it to 0600");
      expect(result.output).toContain("umask 077");
    } finally {
      fake.cleanup();
    }
  });
});

describe("doctor usage rows over a fake usagemux", () => {
  const claudeGreen = `if [ "$1" = "--version" ]; then printf '2.1.300 (Claude Code)\\n'; exit 0; fi`;
  const claudeHome = (): Record<string, string> => ({
    ".claude/.credentials.json": claudeMirror(Date.now() + 30 * MINUTE),
  });

  test("the window line finds weekly by word boundary, like the quota gate (review round 361)", () => {
    // "biweekly" and "weekday" name other cadences: an unanchored /week/i
    // rendered them as "week N% used" (usagemux emits no such kind today;
    // the gate's own weekly test has been word-bounded since round 20).
    const window = (kind: string) => ({
      kind,
      usedPercent: 40,
      remainingPercent: 60,
      windowMinutes: null,
      resetsAt: null,
    });
    expect(windowLine({ windows: [window("weekly")] } as never)).toContain("week 40% used");
    expect(windowLine({ windows: [window("primary-week")] } as never)).toContain("week");
    expect(windowLine({ windows: [window("biweekly")] } as never)).toBe("no window reported");
    expect(windowLine({ windows: [window("weekday")] } as never)).toBe("no window reported");
    expect(windowLine({ windows: [] } as never)).toBe("no window reported");
  });

  test("a weekly span renders the week line whatever the window's name (review round 381)", () => {
    // The gate's own rule (quota-gate.ts isWeekly) counts a one-week span
    // as weekly without reading the name; the row's summary used the name
    // test alone, so a weekly-by-span pool (the repo's own cursor-grok-bot
    // example) never rendered a "week N% used" line.
    const spanWindow = (windowMinutes: number) => ({
      kind: "cursor-grok-bot",
      usedPercent: 98,
      remainingPercent: 2,
      windowMinutes,
      resetsAt: null,
    });
    expect(windowLine({ windows: [spanWindow(10_080)] } as never)).toContain("week 98% used");
    // A longer span (a monthly cap) is not weekly, with or without the name.
    expect(windowLine({ windows: [spanWindow(43_829)] } as never)).toBe("no window reported");
  });

  test("a window below the ceiling is QUOTA-LOW and broken, with the gate's verdict", async () => {
    const fake = createFakeBinaryEnv(
      greenBase({ claude: claudeGreen, usagemux: fakeUsagemux({ remainingPercent: 5, usedPercent: 95 }) })
    );
    try {
      const result = await runDoctor(["--only", "claude"], {
        path: fake.env.PATH!,
        home: fixtureHome(claudeHome(), homes),
      });
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("| QUOTA-LOW |");
      expect(result.output).toContain("gate: refuse");
      expect(result.output).toContain("--quota-ceiling");
    } finally {
      fake.cleanup();
    }
  });

  test("an unreadable window is QUOTA-UNREADABLE with usagemux's message verbatim", async () => {
    const fake = createFakeBinaryEnv(
      greenBase({
        claude: claudeGreen,
        usagemux: fakeUsagemux({ status: "unavailable", message: "sign in to the CLI" }),
      })
    );
    try {
      const result = await runDoctor(["--only", "claude"], {
        path: fake.env.PATH!,
        home: fixtureHome(claudeHome(), homes),
      });
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("| QUOTA-UNREADABLE |");
      expect(result.output).toContain("sign in to the CLI");
      expect(result.output).toContain("usagemux snapshot --client claude asks the provider now");
      expect(result.output).toContain("codexbar: unreachable");
    } finally {
      fake.cleanup();
    }
  });

  test.each([
    ["0.2.1", "USAGEMUX-STALE", "brew upgrade bindsch/tap/usagemux"],
    ["1.0.0", "ok: usagemux 1.0.0", null],
  ])("a usagemux reading %s is the environment row %s", async (version, row, remedy) => {
    const fake = createFakeBinaryEnv(
      greenBase({ claude: claudeGreen, usagemux: fakeUsagemux({ version }) })
    );
    try {
      const result = await runDoctor(["--only", "claude"], {
        path: fake.env.PATH!,
        home: fixtureHome(claudeHome(), homes),
      });
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain(`usagemux: ${row.startsWith("ok") ? "" : ""}${row}`);
      if (remedy !== null) expect(result.output).toContain(remedy);
    } finally {
      fake.cleanup();
    }
  });

  test("no usagemux is a warn row, unreadable usage cells, and exit 0", async () => {
    const fake = createFakeBinaryEnv({ scode: fakeScodeHelp(), claude: claudeGreen });
    try {
      const result = await runDoctor(["--only", "claude"], {
        path: fake.env.PATH!,
        home: fixtureHome(claudeHome(), homes),
      });
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("usagemux: USAGEMUX-MISSING");
      expect(result.output).toContain("unreadable (usagemux is not installed)");
      expect(result.output).toContain("| QUOTA-UNREADABLE |");
      expect(result.output).toContain("brew install bindsch/tap/usagemux");
    } finally {
      fake.cleanup();
    }
  });

  test("doctor reads stored readings and asks no provider (a live one took four minutes per agent on 2026-12-29)", async () => {
    const fake = createFakeBinaryEnv(greenBase({ claude: claudeGreen }));
    try {
      const result = await runDoctor(["--only", "claude"], { path: fake.env.PATH!, home: fixtureHome(claudeHome(), homes) });
      expect(result.exitCode).toBe(0);
      const calls = readPathMarker(fake.env, "usagemux-calls.log").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("arguments=snapshot --cached --client claude --format json");
      expect(result.output).toContain("[read just now]");
    } finally { fake.cleanup(); }
  });

  test("a reading from the future decides nothing, as at a launch (review 2026-12-30)", async () => {
    const fetchedAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const fake = createFakeBinaryEnv(greenBase({ claude: claudeGreen, usagemux: fakeUsagemux({ remainingPercent: 5, usedPercent: 95, fetchedAt }) }));
    try {
      const result = await runDoctor(["--only", "claude"], { path: fake.env.PATH!, home: fixtureHome(claudeHome(), homes) });
      expect(result.output).toContain("gate: proceed [read in the future: check the clock]");
      expect(result.output).not.toContain("| QUOTA-LOW |");
    } finally { fake.cleanup(); }
  });

  test("a usagemux without stored readings is named as too old", async () => {
    const old = `if [ "$1" = "--version" ]; then printf 'usagemux 1.2.0\\n'; exit 0; fi\necho 'Unknown option "--cached".' >&2; exit 64`;
    const fake = createFakeBinaryEnv(greenBase({ claude: claudeGreen, usagemux: old }));
    try {
      const result = await runDoctor(["--only", "claude"], { path: fake.env.PATH!, home: fixtureHome(claudeHome(), homes) });
      expect(result.output).toContain("unreadable (stored readings need usagemux 1.3.0 or newer; upgrade usagemux)");
    } finally { fake.cleanup(); }
  });

  test("a reading too old for a launch shows its age and decides nothing", async () => {
    const fetchedAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const fake = createFakeBinaryEnv(greenBase({ claude: claudeGreen, usagemux: fakeUsagemux({ remainingPercent: 5, usedPercent: 95, fetchedAt }) }));
    try {
      const result = await runDoctor(["--only", "claude"], { path: fake.env.PATH!, home: fixtureHome(claudeHome(), homes) });
      expect(result.output).toMatch(/gate: proceed \[read 1(79|80) min ago\]/);
      expect(result.output).not.toContain("| QUOTA-LOW |");
    } finally { fake.cleanup(); }
  });

  test("the keychain row is skipped under the test seam", async () => {
    const fake = createFakeBinaryEnv(greenBase({ claude: claudeGreen }));
    try {
      const result = await runDoctor(["--only", "claude"], {
        path: fake.env.PATH!,
        home: fixtureHome(claudeHome(), homes),
      });
      expect(result.output).toContain("keychain: skipped: Keychain access is disabled by codemux policy");
    } finally {
      fake.cleanup();
    }
  });
});
