// A Kimi model with `dynamically_loaded_tools` defers MCP tools and sends
// `select_tools` instead; the experiment config must keep the experiment
// tools inline and deny `select_tools` (live gate, 2026-12-24).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KIMI_EXPERIMENT_DISALLOWED_TOOLS, kimiExperimentServerEntry, writeKimiExperimentConfig } from "../src/experiment-kimi-config.js";
import type { ExperimentHttpRelay } from "../src/experiment-relay.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("the experiment server entry is never deferred", () => {
  expect(kimiExperimentServerEntry("http://127.0.0.1:1/mcp", "token", 5000)).toEqual({
    url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer token" },
    startupTimeoutMs: 120_000, toolTimeoutMs: 5000, deferred: false,
  });
});

test("the written config keeps the tools inline and the profile denies select_tools", () => {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-inline-tools-")));
  roots.push(root);
  const home = join(root, "kimi");
  mkdirSync(home, { mode: 0o700 });
  const agentFile = join(root, "agent.md");
  writeFileSync(agentFile, "placeholder\n", { mode: 0o600 });
  const relay = { spec: { name: "experiment" }, url: "http://127.0.0.1:1/mcp", token: "fixture-token" } as unknown as ExperimentHttpRelay;
  writeKimiExperimentConfig(relay, home, agentFile);
  const mcp = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"));
  expect(mcp.mcpServers.experiment.deferred).toBe(false);
  const frontmatter = readFileSync(agentFile, "utf8").split("---")[1]!;
  expect(frontmatter).toContain('tools: ["mcp__experiment__*"]');
  expect(frontmatter).toContain('disallowedTools: ["select_tools"]');
  expect(KIMI_EXPERIMENT_DISALLOWED_TOOLS).toEqual(["select_tools"]);
});
