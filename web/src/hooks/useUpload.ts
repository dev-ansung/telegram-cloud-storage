import { api } from "@/lib/api";
import type { CompleteUploadResponse, CreateUploadResponse } from "@/lib/types";
import { useCallback, useRef, useState } from "react";

export const CHUNK_SIZE = 16_777_216;

export interface UploadState {
  running: boolean;
  progress: number;
  status: string;
  error: string | null;
}

interface Runner {
  state: UploadState;
  start: (file: File, channel: string | undefined, allowFailover: boolean) => Promise<void>;
  cancel: () => void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** PUT every 16 MiB part in order, reporting progress as it goes. */
async function uploadParts(
  file: File,
  created: CreateUploadResponse,
  cap: string,
  abort: AbortController,
  onProgress: (part: number, total: number) => void,
): Promise<void> {
  const total = created.total_chunks;
  const chunkSize = created.chunk_size || CHUNK_SIZE;
  for (let part = 0; part < total; part++) {
    if (abort.signal.aborted) throw new Error("Upload cancelled.");
    const startByte = part * chunkSize;
    const endByte = Math.min(startByte + chunkSize, file.size);
    const put = await fetch(
      `/transfer/uploads/${encodeURIComponent(created.upload_id)}/${part}?token=${encodeURIComponent(cap)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: file.slice(startByte, endByte),
        signal: abort.signal,
      },
    );
    if (!put.ok) {
      const t = await put.text();
      throw new Error(`HTTP ${put.status}: ${t}`);
    }
    onProgress(part + 1, total);
  }
}

/** Chunked browser upload: 16 MiB parts via signed transfer URLs. */
export function useUpload(token: string, onComplete: () => Promise<void>): Runner {
  const [state, setState] = useState<UploadState>({
    running: false,
    progress: 0,
    status: "",
    error: null,
  });
  const abortRef = useRef<AbortController | null>(null);
  const uploadIdRef = useRef<string | null>(null);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    const id = uploadIdRef.current;
    if (id && token) {
      void api(token, `/api/uploads/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }).catch(() => {
        // Best effort: the session expires on its own.
      });
    }
    setState((prev) => ({ ...prev, status: "Upload cancelled." }));
  }, [token]);

  const start = useCallback(
    async (file: File, channel: string | undefined, allowFailover: boolean) => {
      if (!token) {
        setState({ running: false, progress: 0, status: "", error: "Connect above first." });
        return;
      }
      const abort = new AbortController();
      abortRef.current = abort;
      setState({ running: true, progress: 0, status: "", error: null });
      try {
        const created = await api<CreateUploadResponse>(token, "/api/uploads", {
          method: "POST",
          body: {
            filename: file.name,
            mime_type: file.type || "application/octet-stream",
            size: file.size,
            channel,
            allow_failover: allowFailover,
          },
          signal: abort.signal,
        });
        uploadIdRef.current = created.upload_id;
        const cap = new URL(created.upload_url, window.location.origin).searchParams.get("token");
        if (!cap) throw new Error("Upload session did not return a transfer capability.");
        await uploadParts(file, created, cap, abort, (donePart, total) => {
          const pct = Math.round((donePart / total) * 100);
          setState((prev) => ({
            ...prev,
            progress: pct,
            status: `Part ${donePart} of ${total} uploaded (${pct}%).`,
          }));
        });
        const done = await api<CompleteUploadResponse>(
          token,
          `/api/uploads/${encodeURIComponent(created.upload_id)}/complete`,
          { method: "POST", body: {} },
        );
        setState((prev) => ({
          ...prev,
          status: `Upload complete. File ID: ${done.file_id} (${done.size_bytes} bytes, ${done.chunk_count} chunks).`,
        }));
        await onComplete();
      } catch (e) {
        if (abort.signal.aborted) {
          setState((prev) => ({ ...prev, status: "Upload cancelled." }));
        } else {
          setState((prev) => ({ ...prev, error: errorText(e) }));
        }
      } finally {
        setState((prev) => ({ ...prev, running: false }));
      }
    },
    [token, onComplete],
  );

  return { state, start, cancel };
}
