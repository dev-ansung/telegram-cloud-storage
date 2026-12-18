// Worker-served pages: the simple root page (GET /) and the admin
// dashboard (GET /dashboard; GET /admin redirects there).
//
// Both are React + shadcn/ui apps built in web/ (Vite, single file,
// separate builds so / never downloads the admin tabs). Their built
// output is committed as root-html.ts and admin-html.ts — regenerate
// with `npm run build:web` from the repo root. The pages are
// unauthenticated HTML; the API token is entered in the page, stored
// only in localStorage on this origin (one key, shared by both pages),
// and sent only as an Authorization Bearer token to same-origin /api/*
// calls. No real token, bot token, or channel ID is embedded here.

import { ADMIN_HTML } from "./admin-html";
import { ROOT_HTML } from "./root-html";

export { ADMIN_HTML, ROOT_HTML };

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
