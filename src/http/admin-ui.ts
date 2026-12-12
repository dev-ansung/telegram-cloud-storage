// Worker-served admin UI (GET / and GET /admin).
//
// The dashboard is a React + shadcn/ui app built in web/ (Vite, single
// file). Its built output is committed as admin-html.ts — regenerate it
// with `npm run build:web` from the repo root after changing the
// dashboard (see README.md "Admin dashboard"). The page is
// unauthenticated HTML; the admin API token is entered in the page,
// stored only in localStorage on this origin, and sent only as an
// Authorization Bearer header to same-origin /api/* calls. No real
// token, bot token, or channel ID is embedded here.

import { ADMIN_HTML } from "./admin-html";

export { ADMIN_HTML };

export function adminPageResponse(): Response {
  return new Response(ADMIN_HTML, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
