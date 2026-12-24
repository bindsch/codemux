import { closeSync, constants, fstatSync, ftruncateSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertAiderHistoryForTurn } from "./aider-session.js";

/** The session's prompt file: beside the history file, in the session
 * directory codemux owns (mode 0700). `--message-file` names it
 * (AIDER_SESSION_PROMPT_FLAG, aider-session.ts), so the prompt text is not
 * in the process list. */
export const aiderSessionPromptPath = (historyPath: string): string =>
  join(dirname(historyPath), "prompt.txt");

/** Writes the turn's prompt before every turn spawn and returns the path.
 * The file is owner-only (0600) and is rewritten in place. The sandboxed
 * child can write the session directory, so the descriptor is checked
 * before the truncate: a link, a foreign owner, another mode, or a second
 * hard link is refused, and the turn fails instead of writing the prompt
 * somewhere else. */
export function prepareAiderSessionPrompt(historyPath: string, prompt: string): string {
  assertAiderHistoryForTurn(historyPath);
  const path = aiderSessionPromptPath(historyPath);
  const fd = openSync(path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
      throw new Error("aider session prompt must be an owned regular file with mode 0600 and one link");
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, prompt);
  } finally { closeSync(fd); }
  return path;
}
