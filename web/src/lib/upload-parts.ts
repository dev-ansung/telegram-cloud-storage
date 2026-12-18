import type { PartAssignment, UploadStatusResponse } from "./types";

/** The parts still to send for one session, fresh or resumed. */
export interface PartPlan {
  uploadId: string;
  chunkSize: number;
  totalParts: number;
  /** Part numbers still to send; progress starts at total - parts.length. */
  parts: number[];
  capability: string;
  /** Part number -> assigned bot (channel id) from the striping
   * snapshot. Parts without an entry share one queue. */
  assignments?: ReadonlyMap<number, string>;
}

/** Build the scheduler's part->bot map from a server assignment list. */
export function assignmentMap(
  assignments: PartAssignment[] | undefined,
): ReadonlyMap<number, string> {
  return new Map((assignments ?? []).map((a) => [a.part_number, a.channel_id]));
}

/**
 * A session can be resumed only while it is still open and unexpired,
 * and only for the file it was created for. The status response has no
 * expected-size field, so the size check is via total_chunks (the
 * localStorage fingerprint already pins name + size + lastModified).
 * Only an open session carries a transfer capability, so a resumable
 * status always has one to send parts with.
 */
export function isResumable(
  status: UploadStatusResponse,
  file: File,
): status is UploadStatusResponse & { capability: string } {
  if (status.status !== "created" && status.status !== "uploading") return false;
  if (!status.capability) return false;
  if (new Date(status.expires_at).getTime() <= Date.now()) return false;
  if (!status.chunk_size || status.chunk_size <= 0) return false;
  if (status.total_chunks !== Math.ceil(file.size / status.chunk_size)) return false;
  return status.uploaded_chunks.length + status.missing_chunks.length === status.total_chunks;
}

interface PutPartResult {
  part_assignments?: PartAssignment[];
}

async function putPart(
  file: File,
  plan: PartPlan,
  part: number,
  signal: AbortSignal,
): Promise<PutPartResult> {
  const startByte = part * plan.chunkSize;
  const endByte = Math.min(startByte + plan.chunkSize, file.size);
  const put = await fetch(
    `/transfer/uploads/${encodeURIComponent(plan.uploadId)}/${part}?token=${encodeURIComponent(plan.capability)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(startByte, endByte),
      signal,
    },
  );
  if (!put.ok) {
    const t = await put.text();
    throw new Error(`HTTP ${put.status}: ${t}`);
  }
  return (await put.json().catch(() => ({}))) as PutPartResult;
}

/**
 * Per-bot part scheduler: one part in flight per bot, parallelism
 * only across bots. A PUT response carrying updated part_assignments
 * (mid-upload re-placement) re-schedules the remaining parts.
 */
class PartScheduler {
  readonly #file: File;
  readonly #plan: PartPlan;
  readonly #abort: AbortController;
  readonly #inner = new AbortController();
  readonly #onProgress: (doneCount: number, total: number) => void;
  readonly #assignments: Map<number, string>;
  readonly #pending: number[];
  readonly #busyBots = new Set<string>();
  readonly #inFlight = new Map<number, Promise<void>>();
  #doneCount: number;
  #firstError: unknown = null;

  constructor(
    file: File,
    plan: PartPlan,
    abort: AbortController,
    onProgress: (doneCount: number, total: number) => void,
  ) {
    this.#file = file;
    this.#plan = plan;
    this.#abort = abort;
    this.#onProgress = onProgress;
    this.#assignments = new Map(plan.assignments ?? []);
    this.#pending = [...plan.parts];
    this.#doneCount = plan.totalParts - plan.parts.length;
  }

  #botOf(part: number): string {
    return this.#assignments.get(part) ?? "default";
  }

  #launch(part: number): void {
    const bot = this.#botOf(part);
    this.#busyBots.add(bot);
    const task = putPart(this.#file, this.#plan, part, this.#inner.signal).then(
      (result) => this.#onPartDone(result),
      (e: unknown) => {
        if (!this.#abort.signal.aborted) this.#firstError ??= e;
        this.#inner.abort();
      },
    );
    this.#inFlight.set(
      part,
      task.finally(() => {
        this.#busyBots.delete(bot);
        this.#inFlight.delete(part);
      }),
    );
  }

  #onPartDone(result: PutPartResult): void {
    if (result.part_assignments) {
      for (const a of result.part_assignments) {
        this.#assignments.set(a.part_number, a.channel_id);
      }
    }
    this.#doneCount += 1;
    this.#onProgress(this.#doneCount, this.#plan.totalParts);
  }

  #launchEligible(): void {
    if (this.#firstError !== null || this.#inner.signal.aborted) return;
    for (let i = 0; i < this.#pending.length; ) {
      const part = this.#pending[i];
      if (part === undefined || this.#busyBots.has(this.#botOf(part))) {
        i += 1;
        continue;
      }
      this.#pending.splice(i, 1);
      this.#launch(part);
    }
  }

  async run(): Promise<void> {
    this.#onProgress(this.#doneCount, this.#plan.totalParts);
    const onExternalAbort = () => this.#inner.abort();
    if (this.#abort.signal.aborted) this.#inner.abort();
    else this.#abort.signal.addEventListener("abort", onExternalAbort, { once: true });
    try {
      while (this.#pending.length > 0 || this.#inFlight.size > 0) {
        this.#launchEligible();
        if (this.#inFlight.size === 0) break;
        await Promise.race(this.#inFlight.values());
      }
    } finally {
      this.#abort.signal.removeEventListener("abort", onExternalAbort);
    }
    if (this.#firstError !== null) throw this.#firstError;
    if (this.#abort.signal.aborted) throw new Error("Upload cancelled.");
  }
}

/**
 * PUT the planned parts with one part in flight per bot: parallelism
 * comes only from striping chunks across bots, never from concurrent
 * parts to one bot. Progress counts completed parts. On the first
 * hard failure, stop launching new parts and abort the in-flight
 * PUTs; parts already accepted stay accepted server-side, so resume
 * works from server state. Failures abort only the scheduler's
 * internal controller, never the caller's: the hook tells user cancel
 * from hard failure by checking its own signal.
 */
export async function uploadParts(
  file: File,
  plan: PartPlan,
  abort: AbortController,
  onProgress: (doneCount: number, total: number) => void,
): Promise<void> {
  await new PartScheduler(file, plan, abort, onProgress).run();
}
