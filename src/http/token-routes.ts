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
import { ensureOwnerByName, findOwnerById, listOwners } from "../db/owners";
import {
  type TokenListRow,
  findActiveToken,
  listActiveTokens,
  tokenHashExists,
} from "../db/tokens";
import { badRequest, conflict, notFound } from "./errors";
import {
  type HandlerArgs,
  authRequest,
  isFullScope,
  jsonResponse,
  readJsonBody,
  requireRoot,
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

function tokenView(row: TokenListRow) {
  return {
    id: row.id,
    name: row.name,
    scopes: JSON.parse(row.scopes_json) as string[],
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    expires_at: row.expires_at,
    owner_id: row.owner_id,
    owner_name: row.owner_name,
    token_suffix: row.token_suffix,
  };
}

/** GET /api/me — who the calling token is, so pages can adapt to its scopes. */
export async function meRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await authRequest(request, ctx);
  return jsonResponse({
    id: auth.tokenId,
    name: auth.name,
    scopes: auth.scopes,
    owner_id: auth.ownerId,
    owner_name: auth.ownerName,
  });
}

export async function listTokensRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  await requireRoot(request, ctx);
  const rows = await listActiveTokens(ctx.db);
  const owners = await listOwners(ctx.db);
  return jsonResponse({
    tokens: rows.map(tokenView),
    owners: owners.map((o) => ({ id: o.id, name: o.name })),
  });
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
 * Values people actually pick. Deliberately a short list, not a
 * password-strength engine: the generated token is the strong path,
 * a chosen value only has to not be trivially guessable.
 */
const COMMON_VALUES = new Set([
  "password123",
  "password1234",
  "password12345",
  "123456789012",
  "1234567890123",
  "qwertyuiop12",
  "qwerty123456",
  "letmein12345",
  "admin1234567",
  "administrator",
  "changeme1234",
  "telegram1234",
  "storage12345",
  "iloveyou1234",
  "welcome12345",
  "secret123456",
  "token1234567",
  "abc123456789",
  "111111111111",
  "000000000000",
]);

/**
 * A user-chosen value must survive a Bearer header and the dashboard's
 * paste cleanup unchanged: printable ASCII, no spaces or quotes.
 * Memorable values stay allowed — a phone token you can type is the
 * point — but this API is on the public internet, so there is a floor:
 * 12 characters, 16 for a full-scope (admin) token, and nothing from
 * the common list or one repeated character. Existing tokens are
 * untouched; this only gates creation.
 */
function chosenValueFromBody(body: Record<string, unknown>, scopes: Scope[]): string | undefined {
  if (body.value === undefined || body.value === null || body.value === "") return undefined;
  if (typeof body.value !== "string") throw badRequest("value must be a string");
  const value = body.value;
  if (
    value.length > 256 ||
    ![...value].every((ch) => ch > " " && ch <= "~" && !"\"'`".includes(ch))
  ) {
    throw badRequest("value must be at most 256 printable characters with no spaces or quotes");
  }
  const minimum = isFullScope(scopes) ? 16 : 12;
  if (value.length < minimum) {
    throw badRequest(
      `a chosen token value must be at least ${minimum} characters${minimum === 16 ? " for a full admin token" : ""} — or leave it blank for a random one`,
    );
  }
  if (COMMON_VALUES.has(value.toLowerCase()) || new Set(value).size === 1) {
    throw badRequest("that token value is too easy to guess — pick a less common one");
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

/**
 * Which owner the new token acts for: `owner_id` names an existing
 * owner, `owner_name` creates one (reusing a case-insensitive name
 * match), neither means the caller's own owner, so a root token minting
 * a phone token keeps its files unless told otherwise. Both together
 * must agree.
 */
async function ownerFromBody(
  ctx: AppContext,
  auth: AuthContext,
  body: Record<string, unknown>,
): Promise<{ id: string; name: string }> {
  const text = (value: unknown, field: string): string => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") throw badRequest(`${field} must be a string`);
    return value.trim();
  };
  const ownerId = text(body.owner_id, "owner_id");
  const ownerName = text(body.owner_name, "owner_name");
  if (ownerName.length > 128) throw badRequest("owner_name must be at most 128 characters");
  if (ownerId) {
    const owner = await findOwnerById(ctx.db, ownerId);
    if (!owner) throw badRequest("owner_id does not name an existing owner");
    if (ownerName && owner.name.toLowerCase() !== ownerName.toLowerCase()) {
      throw badRequest("owner_id and owner_name name different owners");
    }
    return owner;
  }
  if (ownerName) return ensureOwnerByName(ctx.db, ownerName, ctx.now().toISOString());
  return { id: auth.ownerId, name: auth.ownerName };
}

export async function createTokenRoute({ request, ctx }: HandlerArgs): Promise<Response> {
  const auth = await requireRoot(request, ctx);
  const body = await readJsonBody(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const scopes = scopesFromBody(body);
  const value = chosenValueFromBody(body, scopes);
  if (value !== undefined && (await tokenHashExists(ctx.db, await hashApiToken(value)))) {
    throw conflict("That token value is already in use", "token_exists");
  }
  // Before ownerFromBody, which may create an owner: a rejected token
  // must not leave an empty owner behind.
  if (!name || name.length > 128) throw badRequest("token name must be 1-128 characters");
  const expiresAt = expiryFromBody(body);
  const created = await createApiToken(
    ctx.db,
    name,
    scopes,
    expiresAt,
    ctx.now().toISOString(),
    value,
    await ownerFromBody(ctx, auth, body),
  );
  return jsonResponse(
    {
      id: created.token.id,
      name: created.token.name,
      scopes: created.token.scopes,
      created_at: created.token.createdAt,
      expires_at: created.token.expiresAt,
      owner_id: created.token.ownerId,
      owner_name: created.token.ownerName,
      token_suffix: created.plaintext.slice(-4),
      // Shown exactly once; only the hash and last four are stored.
      token: created.plaintext,
    },
    201,
  );
}

export async function revokeTokenRoute({ request, ctx, params }: HandlerArgs): Promise<Response> {
  const auth = await requireRoot(request, ctx);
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
