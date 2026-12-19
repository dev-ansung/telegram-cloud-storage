// Bootstrap admin token (tok_admin) directly in D1.
//
// Query first, insert only when absent, re-read and compare. The SQL
// contains a validated SHA-256 hash and constants — the raw token
// never reaches argv, D1, or a log. A differing existing hash is
// never overwritten: that is either another operator's instance or a
// lost token, and both need a human decision, not a wizard.
//
// Contract (src/auth/api-tokens.ts, migrations 0001 + 0006): root is
// a token holding all 12 scopes; owner_id 'owner_default' is seeded
// by 0006. A drift test compares SCOPES with the TypeScript source.

import { sha256Hex } from "./credentials.mjs";
import { d1Query } from "./d1.mjs";
import { SetupError } from "./redact.mjs";

export const SCOPES = [
  "uploads:create",
  "uploads:read",
  "uploads:complete",
  "uploads:cancel",
  "files:read",
  "files:download",
  "files:delete",
  "channels:read",
  "channels:write",
  "channels:delete",
  "credentials:write",
  "stats:read",
];

const SELECT_ADMIN =
  "SELECT id, token_hash, scopes_json, owner_id, revoked_at, expires_at " +
  "FROM api_tokens WHERE id='tok_admin'";

export async function findAdmin(ctx) {
  const rows = await d1Query(ctx, SELECT_ADMIN);
  return rows[0] ?? null;
}

/** Encrypted data that only the original master key can read. */
export async function hasEncryptedData(ctx) {
  const rows = await d1Query(
    ctx,
    "SELECT (SELECT COUNT(*) FROM bot_credentials) + " +
      "(SELECT COUNT(*) FROM telemetry_archives) AS n",
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

export function adminInsertSql(hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new SetupError("Refusing to insert a non-hash token.");
  // Guarded on both the fixed ID and the unique hash, so a concurrent
  // or ambiguous earlier insert can never be overwritten or duplicated.
  return `INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, owner_id) SELECT 'tok_admin', 'admin', '${hash}', '${JSON.stringify(SCOPES)}', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'owner_default' WHERE NOT EXISTS (SELECT 1 FROM api_tokens WHERE id='tok_admin' OR token_hash='${hash}')`;
}

function verifyAdminRow(row, hash) {
  if (!row) throw new SetupError("tok_admin is still absent after insert. Rerun setup.");
  if (row.token_hash !== hash) {
    throw new SetupError(
      "tok_admin exists with a different token than the one setup holds. " +
        "It was not overwritten. Rerun setup and enter the existing admin " +
        "token, or follow the recovery procedure in the setup guide.",
    );
  }
  const scopes = JSON.parse(row.scopes_json ?? "[]");
  const missing = SCOPES.filter((scope) => !scopes.includes(scope));
  if (missing.length > 0) {
    throw new SetupError(
      `tok_admin is missing scopes (${missing.join(", ")}), so it is not a root token. Fix it deliberately in D1; setup will not rewrite it.`,
    );
  }
  if (row.revoked_at) throw new SetupError("tok_admin is revoked; see the recovery procedure.");
}

/** Insert tok_admin when absent; always re-read and compare. */
export async function ensureAdmin(ctx, adminToken) {
  const hash = sha256Hex(adminToken);
  const existing = await findAdmin(ctx);
  if (!existing) {
    try {
      await d1Query(ctx, adminInsertSql(hash));
    } catch {
      // Ambiguous: the insert may have landed. The re-read decides.
    }
  }
  verifyAdminRow(await findAdmin(ctx), hash);
}
