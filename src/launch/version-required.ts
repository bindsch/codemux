// Launches that refuse an unknown harness version by a rule of their own,
// beside the launch gate. The gate only warns on a plain run when the version
// probe timed out, and these rules would then report the timeout as an
// unverified harness. Such a launch tells the gate that it needs the
// version, and a timeout exits 75.

import { needsCodexNoToolsCatalog } from "../codex-no-tools.js";
import type { RunRequest } from "../types.js";

/** Whether the harness itself enforces a limit of this request, which the
 * sandbox does not: which tools it offers, and whether it uses the web. A
 * release codemux refuses may ignore it, so the version comes first. */
export const harnessEnforcesLimit = (request: Pick<RunRequest, "tools" | "web">): boolean =>
  request.web === false || (request.tools !== undefined && request.tools !== "default");

/** Whether `request` runs only on a version that was read: the native
 * tool-free catalog of Codex (assertCodexNoToolsCatalogVersion) and Cline's
 * tool inventory (assertClineToolVersion). */
export function launchNeedsVersion(request: Pick<RunRequest, "agent" | "tools" | "autonomy" | "experimentMcp">): boolean {
  if (request.agent === "codex") return needsCodexNoToolsCatalog(request);
  return request.agent === "cline" && request.tools === "none";
}
