import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import yaml from "js-yaml";
import { parseModelDefaults, printable } from "./config-defaults.js";
import { ConfigError } from "./config-error.js";
import { readUtf8FileBounded, statEntryPresent } from "./file-io.js";
import type { ModelDefaultRules, ModelMapping } from "./types.js";

export const PROJECT_FILE = ".codemux.yaml";
const MAX_PROJECT_FILE_BYTES = 64 * 1024;

export interface ProjectDefaults {
  path: string;
  rules: ModelDefaultRules;
}

function present(path: string): boolean {
  return statEntryPresent(path, (code) => {
    throw new ConfigError(
      `Could not load project defaults: '${printable(path, 4096)}' could not be inspected (${code})`
    );
  });
}

/** The nearest project file from `start` up to the git root, and that root.
 * Outside a git repository only `start` itself is looked at, so a file in a
 * shared parent such as /tmp never applies. */
function findProjectFile(start: string): { path: string; root: string } | null {
  let path: string | null = null;
  for (let directory = start; ; directory = dirname(directory)) {
    const candidate = join(directory, PROJECT_FILE);
    if (path === null && present(candidate)) path = candidate;
    if (present(join(directory, ".git"))) return path === null ? null : { path, root: directory };
    if (dirname(directory) === directory) break;
  }
  return path !== null && dirname(path) === start ? { path, root: start } : null;
}

function readRules(
  { path, root }: { path: string; root: string },
  models: Readonly<Record<string, ModelMapping>>
): ModelDefaultRules {
  const target = realpathSync(path);
  const inside = relative(root, target);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new ConfigError("the file is a link to a place outside the repository");
  }
  const parsed = yaml.load(readUtf8FileBounded(target, {
    maxBytes: MAX_PROJECT_FILE_BYTES, label: "the file", noFollow: true,
  }));
  if (parsed === undefined || parsed === null) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigError("the root must be a mapping");
  const others = Object.keys(parsed).filter((key) => key !== "defaults");
  if (others.length > 0) {
    throw new ConfigError(`a project file may set only 'defaults', not ${others.slice(0, 5).join(", ")}`);
  }
  return parseModelDefaults((parsed as { defaults?: unknown }).defaults, models, true);
}

/**
 * Reads the model defaults of the project `cwd` is in, or null. The file is
 * repository content, so it is untrusted: `defaults` is the only key it may
 * hold, the read is bounded, and a link may not lead out of the repository.
 */
export function loadProjectDefaults(
  cwd: string,
  models: Readonly<Record<string, ModelMapping>>
): ProjectDefaults | null {
  const found = findProjectFile(realpathSync(cwd));
  if (found === null) return null;
  try {
    return { path: found.path, rules: readRules(found, models) };
  } catch (error) {
    // The YAML parser quotes the file after its first line.
    const message = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
    throw new ConfigError(
      `Could not load project defaults from ${printable(found.path, 4096)}: ${printable(message, 600)}`
    );
  }
}
