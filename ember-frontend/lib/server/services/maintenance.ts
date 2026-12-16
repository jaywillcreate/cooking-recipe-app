import 'server-only';
import { query } from '../db';
import { logger } from '../logger';
import { purgeRetiredImages } from './images';

/**
 * Nightly housekeeping. Rate-limit buckets and dead refresh tokens otherwise
 * accumulate forever (one bucket per IP per endpoint adds up quickly), and the
 * refresh-token lookup needs its index on databases created before it was in
 * schema.sql. Every statement is independent and idempotent.
 */
export async function runMaintenance(): Promise<{ rateLimits: number; refreshTokens: number; retiredImages: number }> {
  const count = async (sql: string): Promise<number> => {
    try {
      return (await query(sql)).length;
    } catch (err) {
      logger.warn({ err: String(err) }, 'Maintenance statement failed');
      return 0;
    }
  };
  await count(`CREATE INDEX IF NOT EXISTS idx_refresh_token_hash ON refresh_tokens(token_hash)`);
  const rateLimits = await count(`DELETE FROM rate_limits WHERE reset_at < now() - interval '1 day' RETURNING 1`);
  const refreshTokens = await count(
    `DELETE FROM refresh_tokens
      WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days' RETURNING 1`,
  );
  await count(`DELETE FROM email_verifications WHERE expires_at < now() RETURNING 1`);
  // Images from the retired Pollinations fallback: removed from storage in batches.
  const retiredImages = await purgeRetiredImages().catch((err) => {
    logger.warn({ err: String(err) }, 'Retired-image purge failed');
    return 0;
  });
  return { rateLimits, refreshTokens, retiredImages };
}
