// HTTP telemetry wrapper (TECHNICAL.md §17): every request gets one
// uniform http event, finalized when the response stream completes,
// disconnects, or errors. Buffered DB/Telegram events flush with it,
// once, best-effort via waitUntil when available.

import type { AppContext } from "../context";
import { HttpError, errorResponseFor } from "../http/errors";
import { TelegramError } from "../telegram/errors";
import { flushTelemetry } from "./db";

export type WaitUntil = (promise: Promise<unknown>) => void;

function statusErrorCode(status: number): string {
  if (status === 416) return "range_not_satisfiable";
  if (status === 501) return "not_implemented";
  return "http_error";
}

function requestBytesOf(request: Request): number | null {
  const raw = request.headers.get("Content-Length");
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function errorCodeOf(error: unknown): string {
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
      } catch (error) {
        finish("error");
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish("disconnected");
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export async function withHttpTelemetry(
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
  if (errorCode === null && status >= 400) errorCode = statusErrorCode(status);
  const requestBytes = requestBytesOf(request);

  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finalize = (responseBytes: number, streamOutcome: "ok" | "disconnected" | "error") => {
    ctx.telemetry.record({
      category: "http",
      name: ctx.telemetry.routeName ?? `${request.method} unmatched`,
      outcome:
        streamOutcome === "ok" && status < 400
          ? "ok"
          : streamOutcome === "ok"
            ? "error"
            : streamOutcome,
      durationMs: Date.now() - started,
      statusCode: status,
      errorCode,
      bytes: responseBytes,
      detail: {
        auth: ctx.telemetry.authType,
        scope: ctx.telemetry.scope,
        request_bytes: requestBytes,
        range_present: request.headers.get("Range") !== null,
      },
    });
    resolveDone();
  };

  const flush = done.then(() => flushTelemetry(ctx.rawDb, ctx.telemetry));
  if (waitUntil) waitUntil(flush);

  if (!response.body || request.method === "HEAD") {
    finalize(0, "ok");
    if (!waitUntil) await flush;
    return response;
  }
  const wrapped = wrapBody(response.body, finalize);
  if (!waitUntil) {
    // No waitUntil (tests/local): flush in background once the
    // client finishes reading; never block the response on it.
    void flush;
  }
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
