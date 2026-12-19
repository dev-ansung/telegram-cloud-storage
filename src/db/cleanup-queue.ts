// Cleanup queue recovery (issue #8). Kept out of repositories.ts,
// which is already over the file-size cap.

import { run } from "./index";

/**
 * Put stranded jobs back in the queue: a job marked `failed` while
 * items were still pending or waiting to retry (the old status
 * derivation let one failed item terminal-fail the whole job) would
 * otherwise never be claimed again, and its Telegram messages would
 * stay forever. Failed items themselves stay failed — they exhausted
 * their attempts — but the rest of the job runs to completion.
 */
export async function requeueStrandedCleanupJobs(db: D1Database, now: string): Promise<number> {
  const result = await run(
    db,
    `UPDATE cleanup_jobs
     SET status = 'retry_wait', available_at = ?, lease_until = NULL, updated_at = ?
     WHERE status = 'failed'
       AND EXISTS (
         SELECT 1 FROM cleanup_job_items
         WHERE job_id = cleanup_jobs.id AND status IN ('pending', 'retry_wait')
       )`,
    now,
    now,
  );
  return result.meta?.changes ?? 0;
}
