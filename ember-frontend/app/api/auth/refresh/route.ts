import { route, unauthorized, json } from '@/lib/server/http';
import { rotateRefreshToken, signAccessToken } from '@/lib/server/services/auth';
import { REFRESH_COOKIE, setRefreshCookie } from '@/lib/server/authCookies';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export const POST = route(async (req: NextRequest) => {
  const raw = req.cookies.get(REFRESH_COOKIE)?.value;
  if (!raw) throw unauthorized('No refresh token');
  const rotated = await rotateRefreshToken(raw, req.headers.get('user-agent') ?? undefined);
  if (!rotated.ok) {
    // Deliberately NOT clearing the cookie here: when two tabs refresh at once
    // the loser's response could otherwise wipe the cookie the winner just set
    // and sign the user out. A dead cookie is harmless — it's revoked or expired.
    if (rotated.raced) return json({ error: 'refresh_raced', message: 'Session was just refreshed — retry' }, 409);
    return json({ error: 'unauthorized', message: 'Session expired' }, 401);
  }
  const res = json({ accessToken: signAccessToken({ sub: rotated.userId, role: rotated.role }) });
  setRefreshCookie(res, rotated.newRaw);
  return res;
});
