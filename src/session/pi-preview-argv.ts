/**
 * The printed argv of an interruptible Pi session: the turn profile's JSON
 * launch rewritten to the RPC mode the session actually starts. Extracted
 * from cli-spawn-prep.ts (file-size split) without behavior change.
 */
export function piRpcPreviewArgv(turnArgv: readonly string[]): string[] {
  const argv = [...turnArgv];
  const mode = argv.indexOf("--mode");
  if (mode < 0 || argv[mode + 1] !== "json") throw new Error("Pi preview requires its JSON profile");
  argv[mode + 1] = "rpc";
  const print = argv.indexOf("--print");
  if (print >= 0) argv.splice(print, 1);
  return argv;
}
