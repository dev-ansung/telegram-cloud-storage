import { ApiError, api } from "@/lib/api";
import { resumeMismatch } from "@/lib/resume-verify";
import type {
  CompleteUploadResponse,
  CreateUploadResponse,
  UploadStatusResponse,
} from "@/lib/types";
import { type PartPlan, assignmentMap, isResumable, uploadParts } from "@/lib/upload-parts";
import { forgetUpload, rememberUpload, rememberedUploadId } from "@/lib/upload-resume";
import { useCallback, useRef, useState } from "react";

export const CHUNK_SIZE = 16_777_216;

/** An interrupted session that can be resumed for the picked file. */
export interface ResumeOffer {
  uploadId: string;
  uploadedCount: number;
  totalParts: number;
}

export interface UploadState {
  running: boolean;
  progress: number;
  done: boolean;
  error: string | null;
  /** Set when a resumable interrupted session exists for the picked file. */
  resume: ResumeOffer | null;
  /** A previous session exists, so "Start over" should be offered. */
  canStartOver: boolean;
}

interface Runner {
  state: UploadState;
  start: (file: File, channel: string | undefined, allowFailover: boolean) => Promise<void>;
  checkResume: (file: File) => Promise<void>;
  resume: (file: File) => Promise<void>;
  startOver: (file: File, channel: string | undefined, allowFailover: boolean) => Promise<void>;
  cancel: () => void;
  reset: () => void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function freshState(): UploadState {
  return {
    running: false,
    progress: 0,
    done: false,
    error: null,
    resume: null,
    canStartOver: false,
  };
}

/** Resume offer for a remembered session still live; a gone one is
 *  forgotten silently, a transient failure keeps the memory. */
async function fetchResumeOffer(token: string, file: File): Promise<ResumeOffer | null> {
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

/** Chunked browser upload with resume: 16 MiB parts via signed URLs. */
export function useUpload(token: string, onComplete: () => Promise<void>): Runner {
  const [state, setState] = useState<UploadState>(freshState);
  const abortRef = useRef<AbortController | null>(null);
  const uploadIdRef = useRef<string | null>(null);
  const fileRef = useRef<File | null>(null);
  const doneCountRef = useRef(0);
  const checkSeqRef = useRef(0);

  const reset = useCallback(() => {
    checkSeqRef.current += 1;
    setState(freshState());
  }, []);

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
    if (fileRef.current) forgetUpload(fileRef.current);
    setState(freshState());
  }, [token]);

  /** Send the planned parts, then complete. On failure (not cancel)
   *  the session stays remembered with a Resume offer. */
  const runPlan = useCallback(
    async (file: File, plan: PartPlan) => {
      const abort = new AbortController();
      abortRef.current = abort;
      uploadIdRef.current = plan.uploadId;
      fileRef.current = file;
      doneCountRef.current = plan.totalParts - plan.parts.length;
      setState((prev) => ({ ...prev, running: true, done: false, error: null }));
      try {
        await uploadParts(file, plan, abort, (doneCount, total) => {
          doneCountRef.current = doneCount;
          setState((prev) => ({ ...prev, progress: Math.round((doneCount / total) * 100) }));
        });
        await api<CompleteUploadResponse>(
          token,
          `/api/uploads/${encodeURIComponent(plan.uploadId)}/complete`,
          { method: "POST", body: {} },
        );
        forgetUpload(file);
        setState({ ...freshState(), done: true, progress: 100 });
        await onComplete();
      } catch (e) {
        if (abort.signal.aborted) {
          setState(freshState());
        } else {
          setState((prev) => ({
            ...prev,
            error: errorText(e),
            canStartOver: true,
            resume: {
              uploadId: plan.uploadId,
              uploadedCount: doneCountRef.current,
              totalParts: plan.totalParts,
            },
          }));
        }
      } finally {
        setState((prev) => ({ ...prev, running: false }));
      }
    },
    [token, onComplete],
  );

  const start = useCallback(
    async (file: File, channel: string | undefined, allowFailover: boolean) => {
      if (!token) {
        setState({ ...freshState(), error: "Connect above first." });
        return;
      }
      setState({ ...freshState(), running: true });
      let created: CreateUploadResponse;
      try {
        created = await api<CreateUploadResponse>(token, "/api/uploads", {
          method: "POST",
          body: {
            filename: file.name,
            mime_type: file.type || "application/octet-stream",
            size: file.size,
            channel,
            allow_failover: allowFailover,
          },
        });
      } catch (e) {
        setState({ ...freshState(), error: errorText(e) });
        return;
      }
      rememberUpload(file, created.upload_id);
      const cap = new URL(created.upload_url, window.location.origin).searchParams.get("token");
      if (!cap) {
        setState({
          ...freshState(),
          error: "Upload session did not return a transfer capability.",
          canStartOver: true,
          resume: {
            uploadId: created.upload_id,
            uploadedCount: 0,
            totalParts: created.total_chunks,
          },
        });
        return;
      }
      const parts = Array.from({ length: created.total_chunks }, (_, i) => i);
      await runPlan(file, {
        uploadId: created.upload_id,
        chunkSize: created.chunk_size || CHUNK_SIZE,
        totalParts: created.total_chunks,
        parts,
        capability: cap,
        assignments: assignmentMap(created.part_assignments),
      });
    },
    [token, runPlan],
  );

  /** On file pick: offer Resume if a remembered session is still live. */
  const checkResume = useCallback(
    async (file: File) => {
      const seq = ++checkSeqRef.current;
      if (!token) return;
      const offer = await fetchResumeOffer(token, file);
      if (!offer || seq !== checkSeqRef.current) return;
      setState((prev) => (prev.running ? prev : { ...prev, canStartOver: true, resume: offer }));
    },
    [token],
  );

  const resume = useCallback(
    async (file: File) => {
      if (!token) {
        setState({ ...freshState(), error: "Connect above first." });
        return;
      }
      const id = rememberedUploadId(file);
      if (!id) {
        setState((prev) => ({ ...prev, resume: null, error: "No interrupted upload to resume." }));
        return;
      }
      setState((prev) => ({
        ...prev,
        running: true,
        error: null,
        progress: prev.resume
          ? Math.round((prev.resume.uploadedCount / prev.resume.totalParts) * 100)
          : prev.progress,
      }));
      let status: UploadStatusResponse;
      try {
        status = await api<UploadStatusResponse>(token, `/api/uploads/${encodeURIComponent(id)}`);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) forgetUpload(file);
        setState((prev) => ({
          ...prev,
          running: false,
          error: errorText(e),
          canStartOver: true,
          resume: e instanceof ApiError && e.status === 404 ? null : prev.resume,
        }));
        return;
      }
      if (!isResumable(status, file)) {
        forgetUpload(file);
        setState((prev) => ({
          ...prev,
          running: false,
          resume: null,
          canStartOver: true,
          error:
            "That interrupted upload is no longer available (it may have expired). Start over to upload the file fresh.",
        }));
        return;
      }
      // §8.5: accepted parts must match this file before resuming.
      const mismatch = await resumeMismatch(file, status);
      if (mismatch) {
        setState((prev) => ({ ...prev, running: false, error: mismatch, canStartOver: true }));
        return;
      }
      await runPlan(file, {
        uploadId: id,
        chunkSize: status.chunk_size,
        totalParts: status.total_chunks,
        parts: [...status.missing_chunks].sort((a, b) => a - b),
        capability: status.capability,
        assignments: assignmentMap(status.part_assignments),
      });
    },
    [token, runPlan],
  );

  const startOver = useCallback(
    async (file: File, channel: string | undefined, allowFailover: boolean) => {
      const id = rememberedUploadId(file) ?? uploadIdRef.current;
      if (id && token) {
        await api(token, `/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(
          () => {
            // Best effort: the old session expires on its own.
          },
        );
      }
      forgetUpload(file);
      await start(file, channel, allowFailover);
    },
    [token, start],
  );

  return { state, start, checkResume, resume, startOver, cancel, reset };
}
