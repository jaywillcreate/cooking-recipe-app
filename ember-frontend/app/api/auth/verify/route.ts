import { z } from 'zod';
import { route, readBody, json, badRequest, clientIp } from '@/lib/server/http';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { consumeVerification } from '@/lib/server/services/emailVerification';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

/** Redeem an email-confirmation token (POSTed by the /verify page's button). */
export const POST = route(async (req: NextRequest) => {
  await assertRateLimit(`verify:${clientIp(req)}`, 30, 900, 'Too many attempts. Try again later.');
  const { token } = await readBody(req, z.object({ token: z.string().min(20).max(200) }));
  if (!(await consumeVerification(token))) throw badRequest('This confirmation link has expired or was already used.');
  return json({ ok: true });
});
