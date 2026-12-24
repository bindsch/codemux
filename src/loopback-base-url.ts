/**
 * What a loopback listener that stands in for a provider endpoint takes
 * from the endpoint's base URL (the provider meter, the Aider tool loop,
 * and the placeholder a print-only launch shows in their place).
 *
 * The harness is given the loopback origin plus the base URL's own path.
 * The base URL's query string is never part of that: the harness appends
 * its paths to the base URL as a string, so a query there would swallow
 * the appended path, and a query can hold a key (`?api-key=...`) that
 * would then be visible in the harness's arguments, environment, and any
 * printed launch. The listener keeps the query in memory and adds it to
 * each request it forwards.
 */

/** The base URL's path as spelled, byte for byte, without query or fragment. */
export function basePathSuffix(baseUrl: string): string {
  return baseUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/[?#][\s\S]*$/, "");
}

/** The query string of a forwarded request: the base URL's own, then the request's. */
export function forwardedSearch(baseSearch: string, incoming: string): string {
  if (baseSearch === "" || baseSearch === "?") return incoming;
  return incoming === "" || incoming === "?" ? baseSearch : `${baseSearch}&${incoming.slice(1)}`;
}

/** The URL a print-only launch shows where a listener's URL would be: nothing listens on port 0. */
export function placeholderLoopbackUrl(baseUrl: string): string {
  return `http://127.0.0.1:0${basePathSuffix(baseUrl)}`;
}
