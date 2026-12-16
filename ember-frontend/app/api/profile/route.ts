import { z } from 'zod';
import { route, requireUser, readBody, json, notFound, badRequest, forbidden, unauthorized } from '@/lib/server/http';
import { query, queryOne, ensureBakingColumns, ensureDashboardTables } from '@/lib/server/db';
import { CUISINES, DIETS, SKILLS, TIMES, GOALS } from '@/lib/server/recipeSchema';
import { emailStanding } from '@/lib/server/services/emailVerification';
import { verifyPassword } from '@/lib/server/services/auth';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { disconnectCalendar } from '@/lib/server/services/googleCalendar';
import { clearRefreshCookie } from '@/lib/server/authCookies';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export const GET = route(async (req: NextRequest) => {
  const u = requireUser(req);
  await ensureBakingColumns();
  await ensureDashboardTables();
  const p = await queryOne(
    `SELECT p.name, u.email, p.email_daily AS "emailDaily", p.cuisines, p.diets, p.allergies,
            p.skill, p.time_budget AS "time", p.goal, p.onboarded, p.avatar_url AS "avatarUrl",
            p.daily_on_hand AS "dailyOnHand", p.timezone, p.kid_friendly AS "kidFriendly",
            p.daily_hour AS "deliveryHour", p.allergens,
            p.bake_type AS "bakeType", p.bake_flavor AS "bakeFlavor",
            p.target_calories AS "targetCalories", p.target_protein AS "targetProtein",
            p.target_carbs AS "targetCarbs", p.target_fat AS "targetFat",
            (u.password_hash IS NOT NULL) AS "hasPassword"
       FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1`,
    [u.id],
  );
  if (!p) throw notFound('Profile not found');
  const standing = await emailStanding(u.id);
  Object.assign(p, { emailVerified: !!standing?.verified, emailVerificationRequired: !!standing?.required });
  return json({ profile: p, options: { CUISINES, DIETS, SKILLS, TIMES, GOALS } });
});

const patchSchema = z
  .object({
    name: z.string().max(80),
    emailDaily: z.boolean(),
    cuisines: z.array(z.string().max(30)).max(20),
    diets: z.array(z.string().max(30)).max(10),
    allergies: z.string().max(500),
    skill: z.enum(['Beginner', 'Comfortable', 'Adventurous']),
    time: z.enum(['15 min', '30 min', '45 min', '1 hr+']),
    goal: z.enum(['Balanced', 'High protein', 'Low calorie', 'Heart healthy', 'No goal']),
    onboarded: z.boolean(),
    dailyOnHand: z.string().max(500),
    timezone: z.string().max(64),
    kidFriendly: z.boolean(),
    deliveryHour: z.number().int().min(0).max(23),
    allergens: z.array(z.string().max(40)).max(20),
    bakeType: z.string().max(40),
    bakeFlavor: z.string().max(40),
    targetCalories: z.number().int().min(0).max(20000),
    targetProtein: z.number().int().min(0).max(2000),
    targetCarbs: z.number().int().min(0).max(2000),
    targetFat: z.number().int().min(0).max(2000),
  })
  .partial();

const COLS: Record<string, string> = {
  name: 'name', emailDaily: 'email_daily', cuisines: 'cuisines', diets: 'diets', allergies: 'allergies',
  skill: 'skill', time: 'time_budget', goal: 'goal', onboarded: 'onboarded', dailyOnHand: 'daily_on_hand', timezone: 'timezone', kidFriendly: 'kid_friendly', deliveryHour: 'daily_hour', allergens: 'allergens',
  bakeType: 'bake_type', bakeFlavor: 'bake_flavor',
  targetCalories: 'target_calories', targetProtein: 'target_protein', targetCarbs: 'target_carbs', targetFat: 'target_fat',
};

export const PATCH = route(async (req: NextRequest) => {
  const u = requireUser(req);
  const body = await readBody(req, patchSchema);
  if ('bakeType' in body || 'bakeFlavor' in body) await ensureBakingColumns();
  if ('targetCalories' in body || 'targetProtein' in body || 'targetCarbs' in body || 'targetFat' in body) await ensureDashboardTables();
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, col] of Object.entries(COLS)) {
    if (k in body) {
      vals.push((body as Record<string, unknown>)[k]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (sets.length) {
    vals.push(u.id);
    await query(`UPDATE profiles SET ${sets.join(', ')} WHERE user_id = $${vals.length}`, vals);
  }
  return json({ ok: true });
});

const deleteSchema = z.object({
  password: z.string().max(200).optional(),
  confirmEmail: z.string().max(200).optional(),
});

/**
 * Permanently delete the caller's account. Everything keyed to the user
 * (profile, recipes they created, cookbook, plans, logs, sessions, calendar
 * link) is removed by the schema's ON DELETE CASCADE. Requires the current
 * password, or — for Google-only accounts — typing the account email.
 */
export const DELETE = route(async (req: NextRequest) => {
  const u = requireUser(req);
  await assertRateLimit(`acctdelete:${u.id}`, 5, 900, 'Too many attempts. Try again in a few minutes.');
  const body = await readBody(req, deleteSchema);
  const row = await queryOne<{ email: string; password_hash: string | null; role: string }>(
    `SELECT email, password_hash, role FROM users WHERE id = $1`,
    [u.id],
  );
  if (!row) throw unauthorized();
  if (row.role === 'admin') throw forbidden("Admin accounts can't be deleted from the app.");
  if (row.password_hash) {
    if (!body.password || !(await verifyPassword(row.password_hash, body.password))) throw badRequest('Your password is incorrect.');
  } else if ((body.confirmEmail ?? '').trim().toLowerCase() !== row.email.toLowerCase()) {
    throw badRequest('Type your account email address to confirm.');
  }

  // Revoke our Google Calendar grant before the stored token disappears.
  await disconnectCalendar(u.id).catch(() => undefined);
  // image_feedback has no foreign key to users — anonymise it by hand.
  await query(`UPDATE image_feedback SET user_id = NULL WHERE user_id = $1`, [u.id]).catch(() => undefined);
  await query(`DELETE FROM users WHERE id = $1`, [u.id]);

  const res = json({ ok: true });
  clearRefreshCookie(res);
  return res;
});
