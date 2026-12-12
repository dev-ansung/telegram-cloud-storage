// Remember in-progress upload sessions in this browser so an interrupted
// upload can be resumed instead of restarted. The map is keyed by a file
// fingerprint (name + size + lastModified): picking the same file again
// in the same browser finds its session; a different file (even with the
// same name) does not match. This only remembers the session ID — the
// server is the source of truth for which parts are already uploaded,
// and sessions expire 1 hour after creation, so a stale entry is
// validated against GET /api/uploads/:id before any prompt is shown.

const STORAGE_KEY = "tcs_pending_uploads";

export function uploadFingerprint(file: File): string {
  return JSON.stringify([file.name, file.size, file.lastModified]);
}

function readAll(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, string>): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage unavailable (private mode, quota): resume simply won't
    // be offered; the upload itself is unaffected.
  }
}

export function rememberUpload(file: File, uploadId: string): void {
  const map = readAll();
  map[uploadFingerprint(file)] = uploadId;
  writeAll(map);
}

export function rememberedUploadId(file: File): string | null {
  return readAll()[uploadFingerprint(file)] ?? null;
}

export function forgetUpload(file: File): void {
  const map = readAll();
  delete map[uploadFingerprint(file)];
  writeAll(map);
}
