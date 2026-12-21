// Observability (TECHNICAL.md §17): one structured console.log line
// per request or cron run, and one D1 row per Telegram failure that
// exhausted its retries. Nothing else is stored.
//
// Cloudflare already records requests, status, CPU, exceptions, D1
// rows, and cron runs, and Workers Logs keeps console output for
// 7 days on the free tier at zero D1 cost — so per-request history
// belongs there, not in a table competing with file metadata for
// D1's daily write budget. Telegram is the blind spot: it holds the
// bytes and Cloudflare sees only an outbound fetch, so a Bot API
// failure that outlived its retries is worth a durable row.
//
// Log lines carry route templates and internal IDs only: no tokens,
// filenames, signed URLs, aliases, query strings, chat IDs, or raw
// upstream text. Error rows are best-effort — a missing table (a
// migration not yet applied) or a capped D1 must never fail a
// storage operation, a cron run, or the dashboard.

import type { AppContext } from "./context";
import { HttpError, errorResponseFor } from "./http/errors";
import { TelegramError } from "./telegram/errors";
import type { TelegramAttemptEvent } from "./telegram/types";

export type WaitUntil = (promise: Promise<unknown>) => void;

/** Error rows one request may write. An outage failing every chunk
 *  of a large transfer is one incident, not hundreds of rows. */
const MAX_ERROR_ROWS = 10;
const RETENTION_DAYS = 30;
/** Rows one cron prune may delete. One query either way, but every
 *  row is a D1 row written against the daily cap, and failures are
 *  capped at 10 rows per request — 100 a run, every 5 minutes,
 *  drains retention far faster than it can fill. */
const PRUNE_BATCH = 100;

interface PendingTelegramError {
  method: string;
  errorKind: string;
  errorCode: number | null;
  attempts: number;
  retryAfterSeconds: number | null;
  channelId: string | null;
  durationMs: number;
}

/** Per-request (or per-cron-run) log state, filled in as routing,
 *  auth, and Telegram calls happen. In memory only. */
export class RequestLog {
  routeName: string | null = null;
  authType: string | null = null;
  scope: string | null = null;
  telegramCalls = 0;
  telegramFailures = 0;
  readonly errors: PendingTelegramError[] = [];

  constructor(readonly requestId: string) {}

  recordTelegram(event: TelegramAttemptEvent): void {
    this.telegramCalls++;
    if (event.outcome !== "error" || !event.final) return;
    // A cancelled call is the client leaving, not Telegram failing;
    // deleting an already-gone message is the client's documented no-op.
    if (event.errorKind === "cancelled") return;
    if (event.detail === "message_to_delete_not_found") return;
    this.telegramFailures++;
    if (this.errors.length >= MAX_ERROR_ROWS) return;
    this.errors.push({
      method: event.method,
      errorKind: event.errorKind ?? "transient",
      errorCode: event.errorCode,
      attempts: event.attempt + 1,
      retryAfterSeconds: event.retryAfterSeconds,
      channelId: event.channelId,
      durationMs: event.durationMs,
    });
  }
}

/** Persist buffered Telegram failures, best-effort. Never throws. */
export async function flushTelegramErrors(ctx: AppContext): Promise<void> {
  const pending = ctx.log.errors.splice(0);
  if (pending.length === 0) return;
  try {
    await ctx.db.batch(
      pending.map((e) =>
        ctx.db
          .prepare(
            `INSERT INTO telegram_errors
               (created_at, method, error_kind, error_code, attempts,
                retry_after_seconds, channel_id, duration_ms, request_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            ctx.now().toISOString(),
            e.method,
            e.errorKind,
            e.errorCode,
            e.attempts,
            e.retryAfterSeconds,
            e.channelId,
            e.durationMs,
            ctx.log.requestId,
          ),
      ),
    );
  } catch (error) {
    // Missing table, capped D1, or an outage: storage already
    // succeeded or failed on its own merits, but the lost rows must
    // not be silent. One bounded warning per flush, stable fields
    // only — no exception text, SQL, or upstream description.
    const text = error instanceof Error ? error.message : "";
    console.warn(
      JSON.stringify({
        event: "telegram_errors_persistence_failed",
        request_id: ctx.log.requestId,
        reason: /no such table/i.test(text) ? "missing_table" : "write_failed",
        rows_dropped: pending.length,
      }),
    );
  }
}

/** Drop error rows past retention, one bounded batch. Never throws. */
export async function pruneTelegramErrors(ctx: AppContext): Promise<number> {
  const cutoff = new Date(ctx.now().getTime() - RETENTION_DAYS * 86_400_000).toISOString();
  try {
    const result = await ctx.db
      .prepare(
        `DELETE FROM telegram_errors WHERE id IN
           (SELECT id FROM telegram_errors WHERE created_at < ? LIMIT ?)`,
      )
      .bind(cutoff, PRUNE_BATCH)
      .run();
    return result.meta?.changes ?? 0;
  } catch {
    return 0;
  }
}

export interface TelegramErrorRow {
  id: number;
  created_at: string;
  method: string;
  error_kind: string;
  error_code: number | null;
  attempts: number;
  retry_after_seconds: number | null;
  channel_id: string | null;
  duration_ms: number;
  request_id: string;
}

/** Newest failures first; `available: false` when the table does not
 *  exist yet, so the dashboard degrades instead of erroring. */
export async function listTelegramErrors(
  db: D1Database,
  limit: number,
): Promise<{ available: boolean; errors: TelegramErrorRow[] }> {
  try {
    const rows = await db
      .prepare("SELECT * FROM telegram_errors ORDER BY id DESC LIMIT ?")
      .bind(limit)
      .all<TelegramErrorRow>();
    return { available: true, errors: rows.results ?? [] };
  } catch {
    return { available: false, errors: [] };
  }
}

export function errorCodeOf(error: unknown): string {
  if (error instanceof HttpError) return error.code;
  if (error instanceof TelegramError) return error.kind;
  return "internal_error";
}

function wrapBody(
  body: ReadableStream<Uint8Array>,
  onDone: (bytes: number, outcome: "ok" | "disconnected" | "error") => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytes = 0;
  let finished = false;
  const finish = (outcome: "ok" | "disconnected" | "error") => {
    if (finished) return;
    finished = true;
    onDone(bytes, outcome);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish("ok");
          controller.close();
          return;
        }
        if (value) {
          bytes += value.length;
          controller.enqueue(value);
        }
      } catch {
        finish("error");
        // Generic on purpose: a stream error is a platform
        // exception, and the original message could carry upstream
        // text. The log line already carries the stable outcome.
        controller.error(new Error("response stream failed"));
      }
    },
    async cancel(reason) {
      finish("disconnected");
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Run one request and log it when the response stream completes,
 * disconnects, or errors — so a download's Telegram calls and bytes
 * are in its line. Telegram error rows flush behind the response.
 */
export async function withRequestLog(
  ctx: AppContext,
  request: Request,
  requestId: string,
  produce: () => Promise<Response>,
  waitUntil?: WaitUntil,
): Promise<Response> {
  const started = Date.now();
  let response: Response;
  let errorCode: string | null = null;
  try {
    response = await produce();
  } catch (error) {
    errorCode = errorCodeOf(error);
    response = errorResponseFor(error, requestId);
  }
  const status = response.status;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finalize = (responseBytes: number, stream: "ok" | "disconnected" | "error") => {
    console.log(
      JSON.stringify({
        event: "http",
        request_id: requestId,
        route: ctx.log.routeName ?? `${request.method} unmatched`,
        status,
        outcome: stream === "ok" && status >= 400 ? "error" : stream,
        duration_ms: Date.now() - started,
        error_code: errorCode,
        auth: ctx.log.authType,
        scope: ctx.log.scope,
        owner_id: ctx.actor?.ownerId ?? null,
        token_id: ctx.actor?.tokenId ?? null,
        response_bytes: responseBytes,
        telegram_calls: ctx.log.telegramCalls,
        telegram_failures: ctx.log.telegramFailures,
      }),
    );
    resolveDone();
  };
  const flush = done.then(() => flushTelegramErrors(ctx));
  if (waitUntil) waitUntil(flush);
  if (!response.body || request.method === "HEAD") {
    finalize(0, "ok");
    if (!waitUntil) await flush;
    return response;
  }
  const wrapped = wrapBody(response.body, finalize);
  if (!waitUntil) void flush; // tests/local: never block the response
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
