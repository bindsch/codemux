/**
 * Review a27, the contract findings: text that states the opposite of the
 * code (Kimi prompts in process arguments, sessions without a meter), two
 * stale counts, and a scan whose header promised more than it read.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kimiAcpCarries } from "../src/kimi-acp-protocol.js";
import { FIRST_NARROW_FEATURES, NARROW_FEATURES } from "../src/parity/narrow-features.js";
import { MORE_NARROW_FEATURES } from "../src/parity/narrow-more-features.js";
import type { MeterWire } from "../src/provider-meter/policy.js";
import { sourceFiles } from "./helpers/harness-refusals.js";

const read = (path: string): string => readFileSync(join(import.meta.dir, "..", path), "utf8");
/** Text with every run of whitespace as one space, so a wrapped sentence matches. */
const flat = (path: string): string => read(path).replace(/\s+/g, " ");

describe("contracts 1: Kimi prompts and process arguments", () => {
  test("the code keeps a file or stdin prompt out of Kimi's arguments", () => {
    expect(kimiAcpCarries({ agent: "kimi", prompt: "from a file", promptOffArgv: true })).toBe(true);
    expect(kimiAcpCarries({ agent: "kimi", prompt: "inline" })).toBe(false);
  });

  test("the README says the same", () => {
    const text = flat("README.md");
    expect(text).not.toContain("including Kimi even when input comes from a file or stdin");
    expect(text).toContain("Kimi for an inline `-p` prompt of at most 32 KiB");
    expect(text).toContain("A Kimi prompt read from a file or stdin is sent on stdin at any size.");
  });
});

describe("contracts 2 and 3: sessions and TUI launches can have a meter", () => {
  test("no reference or comment says they have none", () => {
    expect(flat("docs/provider-overrides.md")).not.toContain("Sessions have no meter");
    for (const path of ["src/adapters/base-routes.ts", "src/adapters/base-validate.ts", "src/adapters/agy-effort-none.ts"]) {
      const text = flat(path).replace(/ \* | \/\/ /g, " ");
      expect(text, path).not.toMatch(/Sessions and the TUI have no meter|no meter runs there|serves `run` or `check` \(BaseAdapter/);
    }
    expect(read("src/adapters/agy-effort-none.ts")).not.toContain("which runs on run and check only");
  });

  test("the code opens one for both", () => {
    expect(read("src/session/session-meter.ts")).toContain("adapter.meteredCommand");
    expect(read("src/tui-meter.ts")).toMatch(/meter/i);
  });
});

describe("contracts 4: the wires the response reader serves", () => {
  test("the header names every wire of MeterWire and no count of them", () => {
    const wires: Record<MeterWire, string> = {
      "openai-chat": "chat completions", "openai-responses": "Responses", anthropic: "Anthropic", gemini: "Gemini", ollama: "Ollama", cohere: "Cohere",
    };
    const header = read("src/provider-meter/wire.ts").split("\nimport ")[0]!;
    expect(header).not.toMatch(/the four wires/);
    for (const name of Object.values(wires)) expect(header, name).toContain(name);
  });
});

describe("contracts 6: the refusal scan reads all of src/", () => {
  test("src/parity is scanned like every other directory", () => {
    const files = sourceFiles();
    expect(files).toContain("src/parity/unclassified.ts");
    expect(files).toContain("src/adapters/kimi.ts");
  });
});

describe("contracts 7: the changelog's narrow-cell counts", () => {
  test("they are the counts of the lists that ship", () => {
    const text = read("CHANGELOG.md");
    expect<number>(NARROW_FEATURES.length).toBe(FIRST_NARROW_FEATURES.length + MORE_NARROW_FEATURES.length);
    expect(text).toContain(`each such condition now has its own cell (${FIRST_NARROW_FEATURES.length} of them,`);
    expect(text).toContain(`${MORE_NARROW_FEATURES.length} narrow cells were added (${NARROW_FEATURES.length} in all)`);
  });
});
