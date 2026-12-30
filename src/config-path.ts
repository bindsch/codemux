import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Apart from config.ts so that low-level modules can name the directory
 * without loading the configuration parser. */
export function getConfigPath(
  environment: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir()
): string {
  const configuredHome = environment.HOME || environment.USERPROFILE;
  const safeFallbackHome = isAbsolute(fallbackHome) ? fallbackHome : homedir();
  const home = configuredHome && isAbsolute(configuredHome)
    ? configuredHome
    : safeFallbackHome;
  const xdgConfigHome = environment.XDG_CONFIG_HOME;
  const configHome = xdgConfigHome && isAbsolute(xdgConfigHome)
    ? xdgConfigHome
    : join(home, ".config");
  return join(configHome, "codemux", "config.yaml");
}
