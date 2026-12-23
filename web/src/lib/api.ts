import { cleanToken } from "./tokens";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  get httpText(): string {
    return `HTTP ${this.status}${this.code ? ` (${this.code})` : ""}: ${this.message}`;
  }
}

function parseError(status: number, body: string): ApiError {
  let code = "";
  let msg = "";
  try {
    const parsed: unknown = JSON.parse(body || "{}");
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const err = (parsed as { error: { code?: unknown; message?: unknown } }).error;
      if (typeof err.code === "string") code = err.code;
      if (typeof err.message === "string") msg = err.message;
    }
  } catch {
    msg = body || "";
  }
  return new ApiError(status, code, msg || `Request failed (${status})`);
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

/** Same-origin management API call with a scoped bearer token. */
export async function api<T>(token: string, path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cleanToken(token)}`,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  const text = await res.text();
  if (!res.ok) throw parseError(res.status, text);
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

/**
 * Fetch a file's bytes with the bearer token, as a Blob typed by the
 * response Content-Type. Dashboard Open/Download use this instead of
 * minting a signed URL first — one round trip saved before the bytes
 * move. The caller owns the size cap and the signed-URL fallback.
 */
export async function fetchFileBlob(token: string, fileId: string): Promise<Blob> {
  const res = await fetch(`/api/files/${encodeURIComponent(fileId)}/content`, {
    headers: { Authorization: `Bearer ${cleanToken(token)}` },
  });
  if (!res.ok) throw parseError(res.status, await res.text());
  return res.blob();
}

/** Mint a short-lived signed download URL for a file. */
export async function mintDownloadUrl(
  token: string,
  fileId: string,
): Promise<{ download_url: string; expires_at: string }> {
  return api(token, `/api/files/${encodeURIComponent(fileId)}/download-url`, {
    method: "POST",
    body: {},
  });
}

/** Mint a one-file guest upload link for the token's own owner. */
export async function mintUploadInvitation(
  token: string,
): Promise<{ request_url: string; expires_at: string; max_size_bytes: number }> {
  return api(token, "/api/upload-invitations", { method: "POST", body: {} });
}

export interface AliasLink {
  alias: string;
  url: string;
  /** Null for a published chosen name: no expiry. */
  expires_at: string | null;
  custom: boolean;
  max_size_bytes?: number;
}

/** Mint a short download link; a chosen name publishes the file. */
export async function mintDownloadAlias(
  token: string,
  fileId: string,
  custom?: string,
): Promise<AliasLink> {
  return api(token, `/api/files/${encodeURIComponent(fileId)}/share-alias`, {
    method: "POST",
    body: custom === undefined ? {} : { alias: custom, public: true },
  });
}

/** Mint a short guest upload link. Generated only — no name parameter
 *  exists here, matching the server. */
export async function mintInvitationAlias(token: string): Promise<AliasLink> {
  return api(token, "/api/upload-invitations/alias", { method: "POST", body: {} });
}

/** Revoke a short link. The name rides in the body, not a logged path. */
export async function revokeAlias(token: string, alias: string): Promise<void> {
  await api(token, "/api/aliases/revoke", { method: "POST", body: { alias } });
}

/**
 * Why the /api/me connect probe failed. Only a 401 forgets the saved
 * token: any other answer (or no answer) says nothing about the token
 * itself, and a valid-but-limited token never lands here at all — the
 * probe succeeds and its scopes decide where it belongs.
 */
export function connectFailure(e: unknown): { message: string; forget: boolean } {
  if (e instanceof ApiError && e.status === 401) {
    return {
      message: "Token rejected by the server. Check the token and try again.",
      forget: true,
    };
  }
  if (e instanceof ApiError) {
    return { message: `Connection check failed: ${e.httpText}`, forget: false };
  }
  return {
    message: `Network error reaching this Worker: ${e instanceof Error ? e.message : String(e)}`,
    forget: false,
  };
}
