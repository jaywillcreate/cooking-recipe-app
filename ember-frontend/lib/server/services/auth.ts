import 'server-only';
import crypto from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { query, queryOne } from '../db';

export type Role = 'user' | 'admin';
export interface AccessClaims {
  sub: string;
  role: Role;
}

// ─── Passwords (argon2id via @node-rs/argon2 — prebuilt, serverless-safe) ───
export function hashPassword(plain: string): Promise<string> {
  return argonHash(plain);
}
export function verifyPassword(hash: string, plain: string): Promise<boolean> {
  return argonVerify(hash, plain).catch(() => false);
}

// ─── Access tokens (short-lived JWT) ────────────────────────────────────────
export function signAccessToken(claims: AccessClaims): string {
  return jwt.sign({ sub: claims.sub, role: claims.role, typ: 'access' }, config.jwtAccessSecret, {
    algorithm: 'HS256',
    expiresIn: config.accessTtl as jwt.SignOptions['expiresIn'],
  });
}
export function verifyAccessToken(token: string): AccessClaims {
  const claims = jwt.verify(token, config.jwtAccessSecret, { algorithms: ['HS256'] }) as AccessClaims & {
    typ?: string;
    purpose?: string;
  };
  // Only access tokens are bearer credentials — never a JWT minted for another
  // purpose (e.g. an OAuth state). Tokens issued before `typ` existed carry
  // neither claim and stay valid until they expire (15 minutes).
  if (claims.purpose || (claims.typ && claims.typ !== 'access')) throw new Error('wrong_token_type');
  if (!claims.sub || (claims.role !== 'user' && claims.role !== 'admin')) throw new Error('bad_claims');
  return { sub: claims.sub, role: claims.role };
}

/** A valid argon2id hash of nothing useful — verified against when no account exists, to even out timing. */
export const DUMMY_PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$b2d5bWluZ3RoZWhhc2hoYXNo';

// ─── Refresh tokens (opaque, hashed at rest, rotated on use) ─────────────────
const hashToken = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');

export async function issueRefreshToken(userId: string, userAgent?: string): Promise<string> {
  const raw = crypto.randomBytes(48).toString('base64url');
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at, user_agent)
     VALUES ($1, $2, now() + ($3 || ' days')::interval, $4)`,
    [userId, hashToken(raw), String(config.refreshTtlDays), userAgent?.slice(0, 300) ?? null],
  );
  return raw;
}

export type RotateResult =
  | { ok: true; userId: string; role: Role; newRaw: string }
  // `raced`: this token was rotated moments ago (another tab/request won) — the
  // browser already holds the replacement cookie, so the caller should retry.
  | { ok: false; raced: boolean };

export async function rotateRefreshToken(raw: string, userAgent?: string): Promise<RotateResult> {
  const hash = hashToken(raw);
  // Revoke-and-read in one statement so two concurrent requests can't both
  // rotate the same token.
  const row = await queryOne<{ user_id: string; role: Role }>(
    `UPDATE refresh_tokens rt SET revoked_at = now()
       FROM users u
      WHERE u.id = rt.user_id AND rt.token_hash = $1 AND rt.revoked_at IS NULL
        AND rt.expires_at > now() AND u.status = 'active'
      RETURNING rt.user_id, u.role`,
    [hash],
  );
  if (!row) {
    const recent = await queryOne(
      `SELECT 1 FROM refresh_tokens WHERE token_hash = $1 AND revoked_at > now() - interval '30 seconds'`,
      [hash],
    );
    return { ok: false, raced: !!recent };
  }
  const newRaw = await issueRefreshToken(row.user_id, userAgent);
  return { ok: true, userId: row.user_id, role: row.role, newRaw };
}

export async function revokeRefreshToken(raw: string): Promise<void> {
  await query(`UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1`, [hashToken(raw)]);
}

/** Sign the user out everywhere (password change, suspension, account takeover recovery). */
export async function revokeAllRefreshTokens(userId: string): Promise<void> {
  await query(`UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
}
