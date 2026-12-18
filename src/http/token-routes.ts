// API-token management (TECHNICAL.md §12.1). There is deliberately no
// tokens:write scope: managing tokens requires the full 12-scope set, so
// existing admin tokens keep working and a limited token can never
// escalate itself. Plaintext is returned exactly once, at creation, and
// never appears in listings, telemetry, or logs.

import {
  SCOPES,
  type Scope,
  createApiToken,
  hashApiToken,
  parseScopes,
  revokeToken,
} from "../auth/api-tokens";
import type { AuthContext } from "../auth/middleware";
import type { AppContext } from "../context";
import {
  type TokenListRow,
  findActiveToken,
  listActiveTokens,
  tokenHashExists,
} from "../db/tokens";
import { badRequest, conflict, forbidden, notFound } from "./errors";
import {
  type HandlerArgs,
  authRequest,
  jsonResponse,
  readJsonBody,
  routeParam,
} from "./route-helpers";

const UPLOAD_SCOPES: Scope[] = [
  "uploads:create",
  "uploads:read",
  "uploads:complete",
  "uploads:cancel",
];

/** The presets the dashboard offers; the API also accepts explicit scopes. */
export const TOKEN_PRESETS: Record<string, Scope[]> = {
  admin: [...SCOPES],
  files: [...UPLOAD_SCOPES, "files:read", "files:download", "files:delete"],
  upload_download: [...UPLOAD_SCOPES, "files:read", "files:download"],
  read_only: ["files:read", "files:download"],
};

function isFullScope(scopes: string[]): boolean {
  return SCOPES.every((scope) => scopes.includes(scope));
}

/** Authenticate and require the full scope set (see the header note). */
async function requireAdmin(request: Request, ctx: AppContext): Promise<AuthContext> {
  const auth = await authRequest(request, ctx);
  ctx.telemetry.scope = "admin";
  if (!isFullScope(auth.scopes)) {
    throw forbidden("Managing tokens requires a full admin token");
  }
  return auth;
}

function tokenView(row: TokenListRow) {
  return {
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes_json) as string[],
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    expires_at: row.expires_at,
  };
}

/** GET /api/me — who the calling token is, so pages can adapt to its scopes. */
export async function meRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  return jsonResponse({ id: auth.tokenId, name: auth.name, scopes: auth.scopes });
}

export async function listTokensRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAdmin(request, ctx);
  const rows = await listActiveTokens(ctx.db);
  return jsonResponse({ tokens: rows.map(tokenView) });
}

function scopesFromBody(body: Record<string, unknown>): Scope[] {
  if (body.scopes !== undefined) return parseScopes(body.scopes);
  const preset = typeof body.preset === "string" ? TOKEN_PRESETS[body.preset] : undefined;
  if (!preset) {
    throw badRequest(
      "preset must be one of admin, files, upload_download, read_only — or send explicit scopes",
    );
  }
  return [...preset];
}

/**
 * A user-chosen value must survive a Bearer header and the dashboard's
 * paste cleanup unchanged: printable ASCII, no spaces or quotes.
 */
function chosenValueFromBody(body: Record<string, unknown>): string | undefined {
  if (body.value === undefined || body.value === null || body.value === "") return undefined;
  if (typeof body.value !== "string") throw badRequest("value must be a string");
  const value = body.value;
  if (
    value.length > 256 ||
    ![...value].every((ch) => ch > " " && ch <= "~" && !"\"'`".includes(ch))
  ) {
    throw badRequest("value must be 1-256 printable characters with no spaces or quotes");
  }
  return value;
}

function expiryFromBody(body: Record<string, unknown>): string | null {
  if (body.expires_at === undefined || body.expires_at === null) return null;
  if (typeof body.expires_at !== "string" || Number.isNaN(Date.parse(body.expires_at))) {
    throw badRequest("expires_at must be an ISO date-time");
  }
  return new Date(body.expires_at).toISOString();
}

export async function createTokenRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireAdmin(request, ctx);
  const body = await readJsonBody(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const scopes = scopesFromBody(body);
  const value = chosenValueFromBody(body);
  if (value !== undefined && (await tokenHashExists(ctx.db, await hashApiToken(value)))) {
    throw conflict("That token value is already in use", "token_exists");
  }
  const created = await createApiToken(
    ctx.db,
    name,
    scopes,
    expiryFromBody(body),
    ctx.now().toISOString(),
    value,
  );
  return jsonResponse(
    {
      id: created.token.id,
      name: created.token.name,
      scopes: created.token.scopes,
      created_at: created.token.createdAt,
      expires_at: created.token.expiresAt,
      // Shown exactly once; only the hash is stored.
      token: created.plaintext,
    },
    201,
  );
}

export async function revokeTokenRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  const auth = await requireAdmin(request, ctx);
  const id = routeParam(params, "id");
  const target = await findActiveToken(ctx.db, id);
  if (!target) throw notFound("API token not found");
  const now = ctx.now().toISOString();
  // Last-admin first: when the caller is the only admin, that is the real
  // reason the revoke is refused. Hand-written SQL is the only way back
  // from revoking every admin token, so the server simply refuses.
  const targetLive = target.expires_at === null || target.expires_at > now;
  if (targetLive && isFullScope(JSON.parse(target.scopes_json) as string[])) {
    const admins = (await listActiveTokens(ctx.db)).filter(
      (row) =>
        isFullScope(JSON.parse(row.scopes_json) as string[]) &&
        (row.expires_at === null || row.expires_at > now),
    );
    if (admins.length <= 1) {
      throw conflict(
        "This is the last admin token; create another before revoking it",
        "last_admin",
      );
    }
  }
  if (id === auth.tokenId) {
    throw conflict("You cannot revoke the token you are using", "current_token");
  }
  await revokeToken(ctx.db, id, now);
  return jsonResponse({ id, revoked: true });
}
