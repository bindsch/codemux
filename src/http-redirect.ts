/**
 * Which responses are redirects.
 *
 * codemux does not pass a redirect on to a harness (provider-meter/proxy.ts,
 * tool-loop/chat-loop.ts): it would send the harness past the meter. The
 * 3xx range holds more than redirects. A 304 answers a conditional request
 * with "not modified" and names no other location; refused as a redirect,
 * a conditional `GET /models` got a 502. Only the statuses that send the
 * client to a `Location` count here (RFC 9110, section 15.4).
 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export const isRedirect = (response: { status: number }): boolean => REDIRECT_STATUSES.has(response.status);
