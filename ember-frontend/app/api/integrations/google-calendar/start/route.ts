import crypto from 'node:crypto';
import { route, requireUser, json, badRequest } from '@/lib/server/http';
import { config } from '@/lib/server/config';
import { buildCalendarAuthUrl, signCalendarState, CALENDAR_STATE_COOKIE } from '@/lib/server/services/googleCalendar';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Returns the Google consent URL (the client navigates to it). This is a JSON
 * endpoint rather than a redirect because the consent hop is initiated from
 * authenticated fetch — the signed `state` JWT carries the user through the
 * redirect back, and the nonce cookie set here proves the same browser
 * finished the flow.
 */
export const GET = route(async (req: NextRequest) => {
  const u = requireUser(req);
  if (!config.googleEnabled) throw badRequest('Google integration is not configured on this deployment.');
  const nonce = crypto.randomBytes(24).toString('hex');
  const res = json({ url: buildCalendarAuthUrl(signCalendarState(u.id, nonce)) });
  res.cookies.set(CALENDAR_STATE_COOKIE, nonce, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'lax', // sent on the top-level GET redirect back from Google
    path: '/api/integrations/google-calendar',
    maxAge: 600,
  });
  return res;
});
