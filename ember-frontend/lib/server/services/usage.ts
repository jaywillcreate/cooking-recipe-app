import 'server-only';
import { config } from '../config';
import { queryOne } from '../db';
import { tooMany } from '../http';
import { assertRateLimit } from './rateLimit';

/**
 * Per-user rolling-24h generation cap, enforced against the ai_usage log.
 *
 * Every user-triggered kind counts ('web' included — following a site runs a
 * generation too). Failed model calls are free against the quota, since they
 * may be our fault, but they still cost money, so they get a ceiling of their
 * own: without it, a request crafted to fail validation could be replayed
 * indefinitely.
 */
const COUNTED_KINDS = ['create', 'daily', 'web'];
const FAILURE_MULTIPLIER = 4;

async function usageToday(userId: string): Promise<{ used: number; failed: number }> {
  const row = await queryOne<{ used: number; failed: number }>(
    `SELECT (count(*) FILTER (WHERE success AND kind = ANY($2::text[])))::int AS used,
            (count(*) FILTER (WHERE NOT success))::int AS failed
       FROM ai_usage
      WHERE user_id = $1 AND created_at > now() - interval '24 hours'`,
    [userId, COUNTED_KINDS],
  );
  return row ?? { used: 0, failed: 0 };
}

export async function assertUnderDailyLimit(userId: string): Promise<void> {
  const { used, failed } = await usageToday(userId);
  if (used >= config.genDailyLimit) {
    throw tooMany(`Daily creation limit reached (${config.genDailyLimit}/day). It resets on a rolling 24-hour window.`);
  }
  if (failed >= config.genDailyLimit * FAILURE_MULTIPLIER) {
    throw tooMany('Too many attempts failed today — creation is paused for this account. It resets on a rolling 24-hour window.');
  }
}

export async function generationsUsedToday(userId: string): Promise<number> {
  return (await usageToday(userId)).used;
}

/**
 * Every gate a user-triggered generation has to pass, in one place. The
 * per-user burst limit comes first, so a single account can spend only a
 * sliver of the site-wide budget and can't lock everyone else out of it.
 */
export async function assertGenerationAllowed(userId: string): Promise<void> {
  await assertRateLimit(`gen:user:${userId}`, 6, 60, "You're creating quickly — give it a minute.");
  await assertRateLimit('gen:global', 300, 60, 'The kitchen is busy — try again shortly.');
  await assertUnderDailyLimit(userId);
}
