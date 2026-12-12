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
