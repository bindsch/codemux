/** Every command-line option of run, tui, session and check has a parity
 * scope (src/parity/cli-option-features.ts): a cell, a stated reason it
 * cannot differ by harness, or an open item that blocks the release. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { registerCheckCommand } from "../src/check-command.js";
import { getDefaultConfig } from "../src/config.js";
import { CLI_OPTION_FEATURE } from "../src/parity/cli-option-features.js";
import { PARITY_FEATURES } from "../src/parity/index.js";
import { readUnclassified } from "../src/parity/unclassified.js";
import { registerRunCommand } from "../src/run-command.js";
import { registerSessionCommand } from "../src/session/cli.js";
import { registerTuiCommand } from "../src/tui-command.js";

function commands(): Command[] {
  const program = new Command();
  registerRunCommand(program, getDefaultConfig(), () => {});
  registerCheckCommand(program, getDefaultConfig(), () => {});
  registerTuiCommand(program, getDefaultConfig(), () => {});
  (registerSessionCommand as (program: Command, ...rest: unknown[]) => void)(program, getDefaultConfig(), () => {});
  return [...program.commands];
}

test("every option of run, tui, session and check names its parity scope", () => {
  const seen: string[] = [];
  for (const command of commands()) {
    const name = command.name() as keyof typeof CLI_OPTION_FEATURE;
    if (!(name in CLI_OPTION_FEATURE)) continue;
    seen.push(name);
    const flags = command.options.map((option) => option.long ?? option.short ?? "");
    expect([...flags].sort(), name).toEqual(Object.keys(CLI_OPTION_FEATURE[name]).sort());
  }
  expect(seen.sort()).toEqual(["check", "run", "session", "tui"]);
});

test("a scope is a declared cell, a reason, or an open item of the ledger", () => {
  const { ledger } = readUnclassified(JSON.parse(readFileSync(join(import.meta.dir, "..", "PARITY-UNCLASSIFIED.json"), "utf8")));
  const open = new Set(ledger.open.map((item) => item.id));
  for (const [command, options] of Object.entries(CLI_OPTION_FEATURE)) for (const [flag, scope] of Object.entries(options)) {
    if (typeof scope === "string") expect((PARITY_FEATURES as readonly string[]).includes(scope), `${command} ${flag}`).toBe(true);
    else if ("same" in scope) expect(scope.same.trim().length, `${command} ${flag}`).toBeGreaterThan(10);
    else expect(open.has(scope.open), `${command} ${flag}: ${scope.open}`).toBe(true);
  }
});
