import { route, requireUser, json, badRequest } from '@/lib/server/http';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { sendVerificationEmail } from '@/lib/server/services/emailVerification';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

/** (Re)send the signed-in user's email-confirmation link. */
export const POST = route(async (req: NextRequest) => {
  const u = requireUser(req);
  await assertRateLimit(`verifysend:${u.id}`, 3, 3600, 'A confirmation email was sent recently — check your inbox, or try again in an hour.');
  const result = await sendVerificationEmail(u.id);
  if (result === 'unavailable') throw badRequest("Email delivery isn't set up on this site yet.");
  return json({ result });
});
