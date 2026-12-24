import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAiderHermeticHome, type AiderHermeticHome } from "./aider-hermetic.js";
import type { AiderToolsContext } from "./aider-tools.js";

export interface AiderRunFiles extends AiderHermeticHome {
  promptPath: string;
  analyticsPath: string;
  modelSettingsPath?: string;
}

export interface AiderRunContext extends AiderToolsContext {
  aiderRunFiles?: AiderRunFiles;
  /** A print-only launch: nothing starts, so the command is a preview. */
  aiderPrintOnly?: boolean;
}

/** Aider 0.86.2 args.py accepts --message-file, --analytics-log, and
 * --model-settings-file. JSON is valid YAML for its safe_load reader.
 * aider/extra_params merges into every model after its native settings,
 * preserving those defaults and covering weak/editor requests too.
 * The existing private-directory lifecycle supplies mode 0700 and cleanup. */
export function createAiderRunFiles(
  sourceAiderDir: string,
  prompt: string,
  model?: string,
  maxOutputTokens?: number,
  printOnly = false,
  apiBase?: string
): AiderRunFiles {
  const privateHome = createAiderHermeticHome(sourceAiderDir, printOnly);
  try {
    const promptPath = join(privateHome.home, "prompt.txt");
    const analyticsPath = join(privateHome.home, "analytics.jsonl");
    if (!printOnly) {
      writeFileSync(promptPath, prompt, { mode: 0o600, flag: "wx" });
      writeFileSync(analyticsPath, "", { mode: 0o600, flag: "wx" });
    }
    let modelSettingsPath: string | undefined;
    if (maxOutputTokens !== undefined && !model) throw new Error("aider output cap requires a resolved model");
    // `api_base` points every model of the run at the default-route meter (src/own-route.ts).
    if (maxOutputTokens !== undefined || apiBase !== undefined) {
      modelSettingsPath = join(privateHome.home, "model-settings.yml");
      if (!printOnly) writeFileSync(modelSettingsPath, JSON.stringify([{
        name: "aider/extra_params",
        extra_params: { ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }), ...(apiBase === undefined ? {} : { api_base: apiBase }) },
      }]), { mode: 0o600, flag: "wx" });
    }
    return { ...privateHome, promptPath, analyticsPath, modelSettingsPath };
  } catch (error) {
    privateHome.finalize();
    throw error;
  }
}
