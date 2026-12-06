/** The option text every command shares. */
export const PROVIDER_NET_HELP =
  "Sandbox without network except the model provider, through codemux's filtering proxy (requires --sandbox and scode 0.7.0+)";

/** The variables that point a child at the proxy. Both spellings: tools
 * differ in which one they read. The scheme is explicit; Claude Code drops
 * a value it cannot parse as a URL and then runs without a proxy. NO_PROXY
 * is emptied so an inherited exemption cannot send a request around the
 * proxy, where it would only fail. */
export function providerNetEnvironment(port: number): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    ALL_PROXY: url, all_proxy: url, NO_PROXY: "", no_proxy: "",
  };
}

/** Whether this process's one session runs with `--sandbox-provider-net`,
 * set once by the session command (src/session/cli-resume.ts) and read by
 * the registry's start record, which every driver writes through. */
export const PROVIDER_NET_SESSION: { on: boolean } = { on: false };
