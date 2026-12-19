// Remember in-progress upload sessions in this browser so an interrupted
// upload can be resumed instead of restarted. The map is keyed by a file
// fingerprint (name + size + lastModified): picking the same file again
// in the same browser finds its session; a different file (even with the
// same name) does not match. This only remembers the session ID — the
// server is the source of truth for which parts are already uploaded,
// and sessions expire 1 hour after creation, so a stale entry is
// validated against GET /api/uploads/:id before any prompt is shown.

import { ApiError, api } from "./api";
import type { UploadStatusResponse } from "./types";
import { isResumable } from "./upload-parts";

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

/** An interrupted session that can be resumed for the picked file. */
export interface ResumeOffer {
  uploadId: string;
  uploadedCount: number;
  totalParts: number;
}

/** Resume offer for a remembered session still live; a gone one is
 *  forgotten silently, a transient failure keeps the memory. */
export async function fetchResumeOffer(token: string, file: File): Promise<ResumeOffer | null> {
  const id = rememberedUploadId(file);
  if (!id) return null;
  let status: UploadStatusResponse;
  try {
    status = await api<UploadStatusResponse>(token, `/api/uploads/${encodeURIComponent(id)}`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) forgetUpload(file);
    return null;
  }
  if (!isResumable(status, file)) {
    forgetUpload(file);
    return null;
  }
  return {
    uploadId: id,
    uploadedCount: status.uploaded_chunks.length,
    totalParts: status.total_chunks,
  };
}
