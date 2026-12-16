import 'server-only';
import crypto from 'node:crypto';
import { query, queryOne } from '../db';
import { config } from '../config';
import { forbidden } from '../http';
import { sendEmail, emailConfigured, renderVerificationEmail } from './email';

/**
 * Email ownership. Anyone can type any address into the sign-up form, so until
 * the address is confirmed the app must not send mail to it or on the
 * account's behalf — otherwise it's a free way to mail strangers under our
 * name. Google sign-ins arrive verified; password sign-ups confirm via a link.
 *
 * Accounts created before `config.emailVerificationSince` are grandfathered:
 * they keep working exactly as before and are simply offered the chance to
 * confirm. When no email provider is configured nothing can be sent anyway,
 * so nothing is gated.
 */

let ensured: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!ensured) {
    ensured = query(
      `CREATE TABLE IF NOT EXISTS email_verifications (
         token_hash TEXT PRIMARY KEY,
         user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         expires_at TIMESTAMPTZ NOT NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    )
      .then(() => undefined)
      .catch((err) => {
        ensured = null; // allow a retry on the next call
        throw err;
      });
  }
  return ensured;
}

const hashToken = (raw: string): string => crypto.createHash('sha256').update(raw).digest('hex');

export interface EmailStanding {
  email: string;
  verified: boolean;
  /** True when this account has to confirm its address before mail will flow. */
  required: boolean;
}

export async function emailStanding(userId: string): Promise<EmailStanding | null> {
  const row = await queryOne<{ email: string; email_verified: boolean; grandfathered: boolean }>(
    `SELECT email, email_verified, (created_at < $2::timestamptz) AS grandfathered FROM users WHERE id = $1`,
    [userId, config.emailVerificationSince],
  );
  if (!row) return null;
  return {
    email: row.email,
    verified: row.email_verified,
    required: emailConfigured() && !row.email_verified && !row.grandfathered,
  };
}

/** May the app send mail to, or on behalf of, this account? */
export async function mayReceiveEmail(userId: string): Promise<boolean> {
  const s = await emailStanding(userId);
  return !!s && !s.required;
}

export async function assertMaySendEmail(userId: string): Promise<void> {
  if (!(await mayReceiveEmail(userId))) {
    throw forbidden('Confirm your email address first — use “Send confirmation email” on your profile page.');
  }
}

export type SendVerificationResult = 'sent' | 'already_verified' | 'unavailable';

export async function sendVerificationEmail(userId: string): Promise<SendVerificationResult> {
  const s = await emailStanding(userId);
  if (!s) return 'unavailable';
  if (s.verified) return 'already_verified';
  if (!emailConfigured()) return 'unavailable';

  await ensureTable();
  const raw = crypto.randomBytes(32).toString('base64url');
  await query(`DELETE FROM email_verifications WHERE user_id = $1 OR expires_at < now()`, [userId]);
  await query(
    `INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '48 hours')`,
    [hashToken(raw), userId],
  );
  // The link opens a page with a button rather than confirming on GET, so a
  // mail scanner that pre-fetches links can't confirm the address by itself.
  await sendEmail({ to: s.email, ...renderVerificationEmail(`${config.publicOrigin}/verify?token=${raw}`) });
  return 'sent';
}

/** Redeem a confirmation token (single use). */
export async function consumeVerification(raw: string): Promise<boolean> {
  await ensureTable();
  const row = await queryOne<{ user_id: string }>(
    `DELETE FROM email_verifications WHERE token_hash = $1 AND expires_at > now() RETURNING user_id`,
    [hashToken(raw)],
  );
  if (!row) return false;
  await query(`UPDATE users SET email_verified = TRUE WHERE id = $1`, [row.user_id]);
  return true;
}
