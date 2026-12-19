// Worker-served pages: the simple root page (GET /), the admin
// dashboard (GET /dashboard; GET /admin redirects there), and the
// guest upload page (GET /request).
//
// The first two are React + shadcn/ui apps built in web/ (Vite, single
// file, separate builds so / never downloads the admin tabs); the guest
// page is framework-free, a few kilobytes for a stranger's phone. Their
// built output is committed as *-html.ts — regenerate
// with `npm run build:web` from the repo root. The pages are
// unauthenticated HTML; the API token is entered in the page, stored
// only in localStorage on this origin (one key, shared by both pages),
// and sent only as an Authorization Bearer token to same-origin /api/*
// calls. No real token, bot token, or channel ID is embedded here.

import { ADMIN_HTML } from "./admin-html";
import { GUEST_HTML } from "./guest-html";
import { ROOT_HTML } from "./root-html";

export { ADMIN_HTML, GUEST_HTML, ROOT_HTML };

function pageResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function adminPageResponse(): Response {
  return pageResponse(ADMIN_HTML);
}

export function rootPageResponse(): Response {
  return pageResponse(ROOT_HTML);
}

/**
 * The guest page holds a bearer capability, so it gets the strict
 * headers the signed-in pages do not need: nothing third-party can load
 * (the build is one inline file, hence 'unsafe-inline' for its own
 * script and style), no referrer, no cache, no framing.
 */
export function guestPageResponse(): Response {
  return new Response(GUEST_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'",
    },
  });
}
