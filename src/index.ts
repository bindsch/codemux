import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { CodemuxConfig } from "./types.js";

const packageVersion = (() => {
  const packagePath = new URL("../package.json", import.meta.url);
  const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  if (typeof parsed.version !== "string") {
    throw new Error("package.json is missing a string version");
  }
  return parsed.version;
})();

const args = process.argv.slice(2);
// Answered before anything else loads: callers ask it often.
if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
  process.stdout.write(`${packageVersion}\n`);
  process.exit(0);
}

type Register = (program: Command, config: CodemuxConfig, requireValidConfig: () => void, configError?: Error) => void;

const infoCommands = async (): Promise<Register> => {
  const { registerInfoCommands } = await import("./info-commands.js");
  return (program, config, _requireValidConfig, configError) => registerInfoCommands(program, config, configError);
};
/** A command that starts an agent leaves the sweep of old runs for later. */
const agentCommand = (load: () => Promise<Register>) => async (): Promise<Register> => {
  const [register, { deferUpkeep }, { markOwnProcess }] = await Promise.all([load(), import("./upkeep.js"), import("./startup-timing.js")]);
  deferUpkeep();
  markOwnProcess();
  return register;
};

/** Each command with the module that defines it, in the order of the help
 * text. A launch loads its own command's module and no other. */
const commands: Record<string, () => Promise<Register>> = {
  run: agentCommand(async () => (await import("./run-command.js")).registerRunCommand),
  tui: agentCommand(async () => (await import("./tui-command.js")).registerTuiCommand),
  check: agentCommand(async () => (await import("./check-command.js")).registerCheckCommand),
  usage: infoCommands,
  autonomy: infoCommands,
  verify: infoCommands,
  list: infoCommands,
  doctor: infoCommands,
  calls: async () => {
    const { registerCallsCommand } = await import("./calls-command.js");
    return (program) => registerCallsCommand(program);
  },
  complete: async () => {
    const { registerCompleteCommand } = await import("./complete/command.js");
    return (program) => registerCompleteCommand(program);
  },
  session: agentCommand(async () => (await import("./session/cli.js")).registerSessionCommand),
};

const [{ program }, { getDefaultConfig, loadConfig }] = await Promise.all([import("commander"), import("./config.js")]);

let configError: Error | undefined;
const config = (() => {
  try {
    return loadConfig();
  } catch (error) {
    configError = error instanceof Error ? error : new Error(String(error));
    return getDefaultConfig();
  }
})();

function requireValidConfig(): void {
  if (configError) throw configError;
  for (const key of config.ignoredKeys ?? []) {
    console.error(key === "runSlots"
      ? "codemux: the runSlots setting is ignored: parallel runs are no longer limited; remove it from config.yaml"
      : `codemux: the setting '${key.replace(/[\x00-\x1f\x7f-\x9f]/g, "?")}' in config.yaml is unknown to this version and ignored; check its spelling`);
  }
}

program
  .name("codemux")
  .description("Unified CLI for AI coding agents")
  .version(packageVersion)
  .exitOverride((error) => {
    const missingLabelArgument = error.code === "commander.optionMissingArgument" &&
      (error.message.includes("--label") || error.message.includes("--by"));
    process.exit(missingLabelArgument ? 64 : error.exitCode);
  });

// Anything but a command name first (help, a typo, no argument) needs them all.
const named = args[0] !== undefined && Object.hasOwn(commands, args[0]) ? [commands[args[0]]!] : [...new Set(Object.values(commands))];
for (const load of named) (await load())(program, config, requireValidConfig, configError);

await program.parseAsync();
