import 'server-only';
import { queryOne } from '../db';
import { tooMany } from '../http';

/**
 * Fixed-window rate limiter backed by Postgres, so it works across ephemeral
 * serverless instances (an in-memory limiter would reset every cold start).
 * Returns the current count; caller decides. Atomic via a single upsert.
 */
export async function hitRateLimit(bucket: string, windowSeconds: number, amount = 1): Promise<number> {
  const row = await queryOne<{ count: number }>(
    `INSERT INTO rate_limits (bucket, count, reset_at)
       VALUES ($1, $3, now() + ($2 || ' seconds')::interval)
     ON CONFLICT (bucket) DO UPDATE SET
       count    = CASE WHEN rate_limits.reset_at < now() THEN $3 ELSE rate_limits.count + $3 END,
       reset_at = CASE WHEN rate_limits.reset_at < now() THEN now() + ($2 || ' seconds')::interval ELSE rate_limits.reset_at END
     RETURNING count`,
    [bucket, String(windowSeconds), amount],
  );
  return row?.count ?? amount;
}

export async function assertRateLimit(
  bucket: string,
  limit: number,
  windowSeconds: number,
  message?: string,
  amount = 1,
): Promise<void> {
  const count = await hitRateLimit(bucket, windowSeconds, amount);
  if (count > limit) throw tooMany(message ?? 'Too many requests — try again shortly.');
}

/** Current count in a bucket's live window, without adding to it. */
export async function peekRateLimit(bucket: string): Promise<number> {
  const row = await queryOne<{ count: number }>(`SELECT count FROM rate_limits WHERE bucket = $1 AND reset_at > now()`, [bucket]);
  return row?.count ?? 0;
}
