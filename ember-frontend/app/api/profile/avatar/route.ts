import { z } from 'zod';
import { route, requireUser, readBody, json, badRequest } from '@/lib/server/http';
import { query } from '@/lib/server/db';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

// Avatars are rendered for the user on every page, so the URL must point at
// storage we control (uploads land in Vercel Blob) or at Google's avatar CDN
// (set at Google sign-in) — never an arbitrary third-party address.
const ALLOWED_HOST = /(?:\.public\.blob\.vercel-storage\.com|\.googleusercontent\.com)$/i;

export const PUT = route(async (req: NextRequest) => {
  const u = requireUser(req);
  const { avatarUrl } = await readBody(req, z.object({ avatarUrl: z.string().url().max(2000).nullable() }));
  if (avatarUrl) {
    const url = new URL(avatarUrl);
    if (url.protocol !== 'https:' || !ALLOWED_HOST.test(url.hostname)) throw badRequest('Upload a photo instead of linking to one.');
  }
  await query(`UPDATE profiles SET avatar_url = $1 WHERE user_id = $2`, [avatarUrl, u.id]);
  return json({ ok: true });
});
