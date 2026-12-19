// The guest browser's secret per invitation (TECHNICAL.md §12.4):
// what binds a redemption retry to this browser. Stored with the
// date it stops being useful, pruned on each visit, and required to
// be durable before the invitation is consumed — an in-memory secret
// would lose recovery on reload while the link stayed spent, so
// blocked storage refuses up front instead.

const PREFIX = "tcs-guest:";
/** Longest a secret can matter: claim by invitation expiry, session
 *  created at the end of the recovery window (TTL ≤ 24 h + 1 h),
 *  lived a full TTL (24 h), plus the server's day of retention —
 *  under 4 days. Pruning earlier could strand a live recovery. */
const KEEP_MS = 4 * 24 * 60 * 60 * 1000;

export interface SecretStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

interface Stored {
  secret: string;
  keep_until: number;
}

function parse(raw: string | null): Stored | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Stored>;
    if (typeof value.secret === "string" && typeof value.keep_until === "number") {
      return { secret: value.secret, keep_until: value.keep_until };
    }
  } catch {
    // A bare secret from before expiry was stored.
  }
  return /^[A-Za-z0-9_-]{32,128}$/.test(raw) ? { secret: raw, keep_until: 0 } : null;
}

/** Drop secrets past their window; stamp undated legacy ones from now
 *  rather than guessing they are dead. Best effort per entry. */
export function pruneGuestSecrets(storage: SecretStorage, now = Date.now()): void {
  let keys: string[];
  try {
    keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
      (k): k is string => k?.startsWith(PREFIX) ?? false,
    );
  } catch {
    return;
  }
  for (const key of keys) {
    try {
      const stored = parse(storage.getItem(key));
      if (!stored || (stored.keep_until > 0 && stored.keep_until <= now)) {
        storage.removeItem(key);
      } else if (stored.keep_until === 0) {
        storage.setItem(key, JSON.stringify({ ...stored, keep_until: now + KEEP_MS }));
      }
    } catch {
      // One bad entry must not block the page.
    }
  }
}

/**
 * This browser's secret for one invitation, made once (32 random
 * bytes) and kept until the recovery window is certainly over.
 * Throws a user-facing error when storage is unavailable or full,
 * before anything consumes the invitation.
 */
export function guestSecret(
  storage: SecretStorage,
  invitationId: string,
  invitationExpiresAt: number | undefined,
  now = Date.now(),
): string {
  pruneGuestSecrets(storage, now);
  const key = `${PREFIX}${invitationId}`;
  const blocked = new Error(
    "This browser is blocking site storage, which the upload needs to recover from interruptions. Allow storage for this site (or leave private browsing), then try again — the link has not been used.",
  );
  let saved: Stored | null;
  try {
    saved = parse(storage.getItem(key));
  } catch {
    throw blocked;
  }
  if (saved) return saved.secret;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const keepUntil = Math.max(invitationExpiresAt ?? now, now) + KEEP_MS;
  try {
    storage.setItem(key, JSON.stringify({ secret, keep_until: keepUntil }));
    // Some private modes accept the write and keep nothing.
    if (parse(storage.getItem(key))?.secret !== secret) throw blocked;
  } catch {
    throw blocked;
  }
  return secret;
}
