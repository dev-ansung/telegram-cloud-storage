/** One saved token per device, shared by the root page and the dashboard. */
export const TOKEN_KEY = "tcs_admin_token";

export function savedToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveToken(value: string): void {
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage may be unavailable; the session still works.
  }
}

// Token paste robustness: pastes from chat can carry smart punctuation,
// fullwidth characters, zero-width marks, line wraps, quotes, or a
// "Bearer " prefix, and fetch rejects non-Latin-1 header values.
// Ported verbatim from the old dashboard — do not weaken it.

export function cleanToken(raw: string): string {
  if (!raw) return "";
  let s = String(raw).normalize("NFKC");
  s = s.replace(/\u200B|\u200C|\u200D|\uFEFF|\u00AD/g, "");
  s = s.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");
  const m = s.match(/(?:Bearer\s+)?(tcs_[A-Za-z0-9_-]+)/);
  if (m?.[1]) return m[1];
  s = s.replace(/\s+/g, "").replace(/["'`]/g, "");
  s = s.replace(/[^\x20-\x7E]/g, "");
  return s;
}

export function cleanBotToken(raw: string): string {
  if (!raw) return "";
  let s = String(raw).normalize("NFKC");
  s = s.replace(/\u200B|\u200C|\u200D|\uFEFF|\u00AD/g, "");
  s = s.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");
  const m = s.match(/(\d+:[A-Za-z0-9_-]+)/);
  if (m?.[1]) return m[1];
  s = s.replace(/\s+/g, "").replace(/["'`]/g, "");
  return s.replace(/[^\x20-\x7E]/g, "");
}

// The API returns absolute URLs (https://storage.example.com/transfer/…).
// Never prepend the origin to one — that produced doubled-origin links.
// Plain indexOf on purpose: no regex, nothing for a build pipeline to
// mangle (a regex with escaped slashes once broke the whole dashboard).
export function absUrl(u: string): string {
  return u.indexOf("http://") === 0 || u.indexOf("https://") === 0 ? u : window.location.origin + u;
}

/** True when the value looks like a Worker-internal ID, not a Telegram ID. */
export function looksLikeInternalId(value: string): boolean {
  return (
    value.indexOf("ch_") === 0 ||
    value.indexOf("bot_") === 0 ||
    value.indexOf("cred_") === 0 ||
    value.indexOf("tok_") === 0
  );
}
