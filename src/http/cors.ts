// CORS for the browser-based admin dashboard (Muse Space).
// The dashboard runs in a browser on a different origin and calls the
// management APIs with a Bearer token the operator pastes in, so the
// Worker must answer preflights and label every response. The API uses
// Bearer tokens in the Authorization header, never cookies, so there is
// no Access-Control-Allow-Credentials header.

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  // PATCH and HEAD are real route methods (updateChannel; downloads),
  // so they belong here alongside the methods the dashboard uses.
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Idempotency-Key, X-Guest-Capability, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

/** Preflight answer: 204, CORS headers, no auth, no body. */
export function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/** Attach the CORS headers to any response, including error responses,
 *  so the browser can read the status and body. The body stream (if any)
 *  is passed through untouched. */
export function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }
  // Every response, pages and errors included: no MIME sniffing, and
  // no Referer that could carry a signed transfer URL off-origin.
  // File responses set these themselves too (download-service.ts),
  // along with a sandbox CSP for scriptable types.
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
