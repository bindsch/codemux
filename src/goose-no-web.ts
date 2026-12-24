/**
 * `--no-web` on goose (1.50.1).
 *
 * Goose declares no web tool, but its skills extension lists a bundled
 * `web-search` skill in the system prompt: instructions to search the web
 * with shell commands, loaded through the `load_skill` tool. Goose has no
 * switch for one skill, so a `--no-web` run turns the skills extension
 * off. The run then has no `load_skill` tool and no skill list at all,
 * the operator's own skills included.
 *
 * The carrier is a configuration layer: goose reads every file named in
 * `GOOSE_ADDITIONAL_CONFIG_FILES` (a `:`-separated list) on top of
 * config.yaml. The layer's content never changes, so one file under the
 * goose configuration directory serves every run. Live on 2026-12-11
 * (Linux): with the layer, the model request declared no `load_skill`
 * tool and its system prompt had no skills section; without it, both were
 * present, as was the `web-search` line. A `,`-separated list did not
 * apply the layer.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeAllSync, type PartialWrite } from "./write-all.js";

export const GOOSE_ADDITIONAL_CONFIG_ENV = "GOOSE_ADDITIONAL_CONFIG_FILES";

export const GOOSE_NO_SKILLS_CONFIG = [
  "# Written by codemux for --no-web runs: turns the skills extension off.",
  "extensions:",
  "  skills:",
  "    enabled: false",
  "    type: platform",
  "    name: skills",
  "    description: Load and use skills",
  "    bundled: true",
  "    available_tools: []",
  "",
].join("\n");

/** Where the layer lives under the goose configuration directory. */
export function gooseNoSkillsConfigPath(gooseConfigDir: string): string {
  return join(gooseConfigDir, ".codemux", "no-skills.yaml");
}

/** Write the layer unless it is already there with this exact content. A
 * link or another file at the path is refused, never followed or replaced.
 * The file is written whole under a temporary name and linked into place,
 * so a concurrent first run never reads it empty and a write that fails
 * leaves nothing at the path. `write` is a test seam. */
export function ensureGooseNoSkillsConfig(gooseConfigDir: string, write?: PartialWrite): string {
  const path = gooseNoSkillsConfigPath(gooseConfigDir);
  const directory = join(gooseConfigDir, ".codemux");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.no-skills-${randomUUID()}.tmp`);
  try {
    const descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeAllSync(descriptor, GOOSE_NO_SKILLS_CONFIG, write); fchmodSync(descriptor, 0o600); } finally { closeSync(descriptor); }
    linkSync(temporary, path);
    return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== GOOSE_NO_SKILLS_CONFIG) {
    throw new Error(`goose --no-web: ${path} exists and is not the configuration layer codemux writes; remove it and retry`);
  }
  return path;
}

/** The variable's value for a `--no-web` run: the operator's own list,
 * then the layer. A hermetic run passes no operator list: the files in it
 * can add extensions, which are operator customization. */
export function gooseNoWebConfigFiles(gooseConfigDir: string, operatorValue: string | undefined): string {
  const own = gooseNoSkillsConfigPath(gooseConfigDir);
  return operatorValue ? `${operatorValue}:${own}` : own;
}
