/**
 * A hermetic Goose session on Goose's own configuration, with no provider
 * override.
 *
 * A hermetic run carries the provider that Goose's `config.yaml` selects
 * into its private root: the provider, its model and endpoint in the
 * environment, the one key entry of `secrets.yaml` in a private file, and
 * a declared provider's definition (src/own-route-goose.ts,
 * prepareGooseOwn). A session's private root lasts for the session, so
 * every turn prepares the same things again in it: the key or the
 * endpoint may have changed since the turn before, and with a spend limit
 * the endpoint is this session process's meter.
 *
 * The turn child of the turn before could write the root. The files
 * codemux wrote there are removed first, and neither the `config`
 * directory nor `custom_providers` inside it may be a link, so the new
 * files land in the root and nowhere else.
 */
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { GOOSE_RUN_PROVIDER_PREFIX, prepareGooseOwn, type GooseOwnProvider } from "../own-route-goose.js";
import type { RunRequest } from "../types.js";

/** Refuses a link, or anything that is not a directory, where the root's own directory belongs. */
function ownDirectory(path: string): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) return false;
  if (!found.isDirectory()) throw new Error(`the goose session home holds ${path}, which is not a directory of its own`);
  return true;
}

function removeOwnFile(path: string): void {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) return;
  // unlink removes a link itself, never its target.
  unlinkSync(path);
}

/** What one turn of the session carries; `{}` when Goose's own configuration needs nothing. */
export function prepareGooseSessionOwn(runLike: RunRequest, privateRoot: string, local: string | undefined, printOnly = false,
  environment: NodeJS.ProcessEnv = process.env): { gooseOwnProvider?: GooseOwnProvider } {
  if (!printOnly) {
    const config = join(privateRoot, "config");
    if (ownDirectory(config)) {
      removeOwnFile(join(config, "secrets.yaml"));
      const providers = join(config, "custom_providers");
      if (ownDirectory(providers)) {
        for (const name of readdirSync(providers)) if (name.startsWith(GOOSE_RUN_PROVIDER_PREFIX) && name.endsWith(".json")) removeOwnFile(join(providers, name));
      }
    }
  }
  const own = prepareGooseOwn({ ...runLike, hermetic: true }, environment, { ...(local === undefined ? {} : { local }), privateRoot, printOnly });
  return own === null ? {} : { gooseOwnProvider: own };
}
