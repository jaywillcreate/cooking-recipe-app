import { z } from 'zod';
import { query, queryOne } from '@/lib/server/db';
import { route, readBody, unauthorized, json, clientIp } from '@/lib/server/http';
import { verifyPassword, signAccessToken, issueRefreshToken, DUMMY_PASSWORD_HASH, type Role } from '@/lib/server/services/auth';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { setRefreshCookie } from '@/lib/server/authCookies';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

const schema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
  remember: z.boolean().default(true),
});

export const POST = route(async (req: NextRequest) => {
  await assertRateLimit(`login:${clientIp(req)}`, 20, 900, 'Too many attempts. Try again later.');
  const { email, password, remember } = await readBody(req, schema);
  // Also cap attempts against one account, however many addresses they come from.
  await assertRateLimit(`login:acct:${email.toLowerCase()}`, 30, 900, 'Too many attempts. Try again later.');

  const user = await queryOne<{ id: string; password_hash: string; role: Role; status: string }>(
    `SELECT id, password_hash, role, status FROM users WHERE email = $1`,
    [email],
  );
  // Always run a verify to blunt user-enumeration timing.
  const ok = await verifyPassword(user?.password_hash || DUMMY_PASSWORD_HASH, password);

  if (!user || !ok) throw unauthorized('Invalid email or password.');
  if (user.status !== 'active') throw unauthorized('This account is not active.');

  await query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
  const res = json({ accessToken: signAccessToken({ sub: user.id, role: user.role }), user: { id: user.id, email, role: user.role } });
  setRefreshCookie(res, await issueRefreshToken(user.id, req.headers.get('user-agent') ?? undefined), remember);
  return res;
});
