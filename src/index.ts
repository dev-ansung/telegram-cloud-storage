// Worker entry point and request dispatch (TECHNICAL.md §3).
// Scaffold: only GET /healthz is implemented. Every other route returns
// 501 with the stable error envelope from the README / TECHNICAL.md §11.2.

import { notImplementedResponse } from "./http/errors";

export interface Env {
  DB: D1Database;
  SIGNING_SECRET: string;
  MASTER_ENCRYPTION_KEY: string;
}

export default {
  async fetch(request: Request, _env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return Response.json({ ok: true });
    }
    return notImplementedResponse(crypto.randomUUID());
  },
};
