// Shared REST route helpers (TECHNICAL.md §11.1): JSON/body handling,
// route params, absolute URLs, and scoped bearer authentication.
// Domain route modules validate, authenticate, and call services;
// router.ts owns only the route table and dispatch.

import { SCOPES } from "../auth/api-tokens";
import { type AuthContext, authenticate, requireScope } from "../auth/middleware";
import type { AppContext } from "../context";
import { HttpError, badRequest, forbidden, notFound, tooLarge } from "./errors";

export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export async function readJsonBody(
  request: Request,
  maxBytes = 65_536,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > maxBytes) throw tooLarge("Request body is too large");
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw badRequest("Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw badRequest("Request body is not valid JSON");
  }
}

/** Validate the Content-Length header against the byte cap, if present. */
function checkContentLength(request: Request, maxBytes: number): void {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength === null) return;
  const length = Number(contentLength);
  if (!Number.isSafeInteger(length) || length < 0) throw badRequest("Invalid Content-Length");
  if (length > maxBytes) throw tooLarge("Chunk exceeds the maximum part size");
}

/** Drain a body reader with a hard byte cap; rejects oversized bodies (413). */
async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.length;
      if (total > maxBytes) throw tooLarge("Chunk exceeds the maximum part size");
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Read a transfer body with a hard byte cap; rejects oversized bodies (413). */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  checkContentLength(request, maxBytes);
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  return drainReader(reader, maxBytes);
}

export function absoluteUrl(request: Request, path: string): string {
  return `${new URL(request.url).origin}${path}`;
}

/** Read a required route parameter; a missing one is a 404, not a crash. */
export function routeParam(params: Record<string, string>, name: string): string {
  const value = params[name];
  if (value === undefined || value === "") throw notFound();
  return value;
}

/** Authenticate the bearer token, whatever its scopes. */
export async function authRequest(request: Request, ctx: AppContext): Promise<AuthContext> {
  const context = await authenticate(request, ctx.db, ctx.now().toISOString());
  ctx.telemetry.actorTokenId = context.tokenId;
  ctx.actor = context;
  ctx.telemetry.authType = "bearer";
  return context;
}

/** Authenticate the bearer token and require one scope. */
export async function requireAuth(
  request: Request,
  ctx: AppContext,
  scope: string,
): Promise<AuthContext> {
  const context = await authRequest(request, ctx);
  ctx.telemetry.scope = scope;
  requireScope(context, scope);
  return context;
}

/** Authenticate and require every scope (AND, as x-required-scopes
 *  documents it), before the handler reads a body or writes. */
export async function requireScopes(
  request: Request,
  ctx: AppContext,
  scopes: string[],
): Promise<AuthContext> {
  const context = await authRequest(request, ctx);
  ctx.telemetry.scope = scopes.join("+");
  for (const scope of scopes) requireScope(context, scope);
  return context;
}

export function isFullScope(scopes: string[]): boolean {
  return SCOPES.every((scope) => scopes.includes(scope));
}

/** Root: the full 12-scope set. There is no separate admin scope, so
 *  existing admin tokens keep working and limited ones cannot escalate. */
export async function requireRoot(request: Request, ctx: AppContext): Promise<AuthContext> {
  const auth = await authRequest(request, ctx);
  ctx.telemetry.scope = "admin";
  if (!isFullScope(auth.scopes)) throw forbidden("This requires a full admin token");
  return auth;
}

export interface HandlerArgs {
  request: Request;
  ctx: AppContext;
  requestId: string;
  url: URL;
  params: Record<string, string>;
}

export type Handler = (args: HandlerArgs) => Promise<Response>;

export interface RouteEntry {
  methods: string[];
  /** Path segments; literals must match, `:name` captures one segment. */
  pattern: string[];
  handler: Handler;
}
