/** Review 15: the provider meter's output cap (finding 2), the TUI probe's
 * screen model (finding 3) and the meter URL's query string (finding 7).
 * Finding 1 is in kimi-acp-settle.test.ts, 4 in cli-runtime-scode.test.ts,
 * 5 in session-rebind-kimi.test.ts and 6 in process-stdin-fifo.test.ts.
 * No harness is run and no request leaves the process. */
import { afterEach, describe, expect, test } from "bun:test";
import { codexDefaultRouteFlags } from "../src/codex-default-route.js";
import { applyOutputCap, isOpenAiOwnHost } from "../src/provider-meter/policy.js";
import { openDefaultMeterRoute } from "../src/provider-meter/route.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { TuiProbe } from "../src/tui-probe-screen.js";
import { screenRows, trimTerminalOutput } from "../src/tui-screen-grid.js";

type Json = Record<string, unknown>;

describe("review 15, finding 2: the output cap names a field the endpoint accepts", () => {
  const meters: ProviderMeter[] = [];
  afterEach(async () => { for (const made of meters.splice(0)) await made.finish(0); });

  /** The bodies a meter with a 64-token cap forwards to `upstreamBaseUrl`. */
  async function forwarded(upstreamBaseUrl: string, path: string, bodies: Json[]): Promise<{ host: string; body: Json }[]> {
    const seen: { host: string; body: Json }[] = [];
    const made = new ProviderMeter(upstreamBaseUrl, { maxOutputTokens: 64 }, async (request) => {
      seen.push({ host: new URL(request.url).hostname, body: await request.json() as Json });
      return Response.json({ model: "served", choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    meters.push(made);
    const base = made.start();
    for (const body of bodies) {
      await (await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
    }
    return seen;
  }

  test("OpenAI's own API gets max_completion_tokens when the chat request names neither field", async () => {
    const messages = [{ role: "user", content: "hi" }];
    const seen = await forwarded("https://api.openai.com/v1", "/chat/completions", [
      { model: "o3", messages },
      { model: "gpt-4o", messages, max_tokens: 4096 },
      { model: "o3", messages, max_completion_tokens: 4096 },
    ]);
    expect(seen.map((entry) => entry.host)).toEqual(["api.openai.com", "api.openai.com", "api.openai.com"]);
    // Inserted: the field reasoning models accept. Named by the request: lowered where it stands.
    expect(seen.map((entry) => [entry.body.max_tokens, entry.body.max_completion_tokens])).toEqual([[undefined, 64], [64, undefined], [undefined, 64]]);
  });

  test("another OpenAI-compatible server still gets max_tokens, and the legacy completions endpoint always does", async () => {
    const other = await forwarded("https://llm.example.invalid/v1", "/chat/completions", [{ model: "m", messages: [] }]);
    expect([other[0]!.body.max_tokens, other[0]!.body.max_completion_tokens]).toEqual([64, undefined]);
    const legacy = await forwarded("https://api.openai.com/v1", "/completions", [{ model: "gpt-3.5-turbo-instruct", prompt: "hi" }]);
    expect([legacy[0]!.body.max_tokens, legacy[0]!.body.max_completion_tokens]).toEqual([64, undefined]);
    expect(["api.openai.com", "eu.api.openai.com", "API.OPENAI.COM"].map(isOpenAiOwnHost)).toEqual([true, true, true]);
    expect(["api.openai.com.example.invalid", "example.openai.azure.com", "notapi.openai.com", "127.0.0.1", undefined].map(isOpenAiOwnHost))
      .toEqual([false, false, false, false, false]);
  });

  test("Anthropic wire: a thinking budget at or above the lowered max_tokens is lowered below it, or thinking is removed", () => {
    const request = (maxTokens: number, thinking?: Json): Json => ({ model: "m", messages: [], max_tokens: maxTokens, ...(thinking ? { thinking } : {}) });
    // Budget above the cap: half the cap, which is below max_tokens and at least 1024.
    const lowered = request(64_000, { type: "enabled", budget_tokens: 32_000 });
    expect(applyOutputCap("anthropic", lowered, 8000)).toBe(true);
    expect(lowered).toMatchObject({ max_tokens: 8000, thinking: { type: "enabled", budget_tokens: 4000 } });
    // Half the cap would be under the minimum: the minimum, still below max_tokens.
    const small = request(64_000, { type: "enabled", budget_tokens: 32_000 });
    applyOutputCap("anthropic", small, 1500);
    expect(small).toMatchObject({ max_tokens: 1500, thinking: { type: "enabled", budget_tokens: 1024 } });
    // A budget equal to the cap is not below it.
    const equal = request(64_000, { type: "enabled", budget_tokens: 8000 });
    applyOutputCap("anthropic", equal, 8000);
    expect((equal.thinking as Json).budget_tokens).toBe(4000);
    // No budget of at least 1024 fits under a cap of 1024 or less: no thinking.
    for (const cap of [64, 1024]) {
      const none = request(64_000, { type: "enabled", budget_tokens: 32_000 });
      applyOutputCap("anthropic", none, cap);
      expect(none).toEqual({ model: "m", messages: [], max_tokens: cap });
    }
    // Left alone: a budget already below the cap, adaptive thinking, and a request the cap did not change.
    const fits = request(64_000, { type: "enabled", budget_tokens: 2000 });
    applyOutputCap("anthropic", fits, 8000);
    expect((fits.thinking as Json).budget_tokens).toBe(2000);
    const adaptive = request(64_000, { type: "adaptive" });
    applyOutputCap("anthropic", adaptive, 64);
    expect(adaptive.thinking).toEqual({ type: "adaptive" });
    const unchanged = request(4000, { type: "enabled", budget_tokens: 9000 });
    expect(applyOutputCap("anthropic", unchanged, 8000)).toBe(false);
    expect(unchanged).toEqual(request(4000, { type: "enabled", budget_tokens: 9000 }));
  });
});

describe("review 15, finding 7: a base URL's query string stays out of the harness's arguments", () => {
  test("the meter URL has no query; the meter adds the base URL's query to what it forwards", async () => {
    const urls: string[] = [];
    const made = new ProviderMeter("https://gateway.example.invalid/v1?api-key=SYNTHETIC-QUERY-KEY&api-version=7#part", {}, async (request) => {
      urls.push(request.url);
      return Response.json({ model: "served", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    });
    const base = made.start();
    try {
      expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
      // Codex's default route puts the meter URL in argv: the key is not in it.
      const environment = {};
      expect(openDefaultMeterRoute(environment, "codex", base)).toBe(true);
      const argv = codexDefaultRouteFlags(environment, "company");
      expect(argv.join(" ")).toContain(`model_providers.company.base_url=${JSON.stringify(base)}`);
      expect(argv.join(" ")).not.toMatch(/SYNTHETIC-QUERY-KEY|api-version|\?/);
      const post = (path: string) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "x" }) });
      await (await post("/responses")).text();
      await (await post("/responses?stream=1")).text();
      expect(urls).toEqual([
        "https://gateway.example.invalid/v1/responses?api-key=SYNTHETIC-QUERY-KEY&api-version=7",
        "https://gateway.example.invalid/v1/responses?api-key=SYNTHETIC-QUERY-KEY&api-version=7&stream=1",
      ]);
    } finally { await made.finish(0); }
  });
});

describe("review 15, finding 3: an unfinished or cut escape sequence is never drawn", () => {
  const drawn = (raw: string): string[] => screenRows(raw).filter((row) => row !== "");

  test("an unterminated OSC, DCS or CSI sequence at the end is dropped", () => {
    expect(drawn("shown\x1b]0;window title still arriv")).toEqual(["shown"]);
    expect(drawn("shown\x1bP1$r0;1;2 q")).toEqual(["shown"]);
    expect(drawn("shown\x1b]8;;https://example.invalid/a\x1b")).toEqual(["shown"]);
    expect(drawn("shown\x1b[38;5;1")).toEqual(["shown"]);
    // A terminated one still prints nothing, and text after it is drawn.
    expect(drawn("a\x1b]0;title\x07b\x1bPdata\x1b\\c")).toEqual(["abc"]);
  });

  test("a trimmed buffer starts at a line or at an escape sequence, never inside one", () => {
    expect(trimTerminalOutput("short", 100)).toBe("short");
    // The cut lands inside an OSC title: its rest is dropped with it.
    const title = `\x1b]0;${"t".repeat(50)}\x07`;
    const cutInOsc = trimTerminalOutput(`${"x".repeat(100)}${title}\x1b[2;1Hkept`, 45);
    expect(cutInOsc).toBe("\x1b[2;1Hkept");
    expect(drawn(cutInOsc)).toEqual(["kept"]);
    // The cut lands inside a CSI: the sequence's rest is not drawn as text.
    const cutInCsi = trimTerminalOutput(`${"x".repeat(100)}\x1b[38;5;196mred\r\nnext`, 15);
    expect(cutInCsi).toBe("next");
    // Plain text with a line break: the first whole line.
    expect(trimTerminalOutput("aaaa\nbbbb\ncccc", 7)).toBe("cccc");
    // Nothing to cut at in the kept part: nothing is kept, so nothing wrong is drawn.
    expect(trimTerminalOutput(`\x1b]0;${"t".repeat(100)}`, 40)).toBe("");
    // A cut exactly at a boundary keeps everything from it.
    expect(trimTerminalOutput("aaaa\nbbbb", 4)).toBe("bbbb");
    expect(trimTerminalOutput("aaaa\x1b[1mbb", 6)).toBe("\x1b[1mbb");
  });

  test("the probe's bounded output never starts inside a sequence", () => {
    const probe = new TuiProbe("abcdefgh", { settleMs: 100, forceTypeMs: 1_000, submitDelayMs: 50, resubmitMs: 30_000, timeoutMs: 60_000 }, [], 0);
    // One title longer than the 400,000 characters the probe keeps: the cut lands inside it.
    probe.feed(`\x1b]0;${"t".repeat(450_000)}\x07`, 0);
    probe.feed("answer", 1);
    expect(probe.rows.filter((row) => row !== "")).toEqual(["answer"]);
    expect(probe.screen).toBe("answer");
  });
});
