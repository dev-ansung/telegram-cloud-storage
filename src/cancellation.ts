// Caller cancellation, shared by download streaming and the Telegram
// client. A consumer disconnecting or seeking is terminal and normal:
// it must never be classified as a bot failure, retried, or failed over.

export class CancelledError extends Error {
  constructor() {
    super("Cancelled by caller");
    this.name = "CancelledError";
  }
}

export function isCancelled(signal?: AbortSignal, error?: unknown): boolean {
  return error instanceof CancelledError || (signal?.aborted ?? false);
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

/** The caller's signal combined with a timeout (AbortSignal.any is
 * available in Workers and the Node test runtime). */
export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Backoff wait that ends immediately when the caller cancels. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
