import 'server-only';
import { query, queryOne, tx, ensureBakingColumns } from '../db';
import { logger } from '../logger';
import { config } from '../config';
import { generateRecipe, type ProfileForPrompt } from './ai';
import { insertGeneratedRecipe } from './recipes';
import { sendEmail, renderDailyEmail } from './email';
import { mayReceiveEmail } from './emailVerification';
import { buildPreferenceHints, combineAllergies } from './personalization';
import type { GeneratedRecipe } from '../recipeSchema';

interface ProfileRow extends ProfileForPrompt {
  user_id: string;
  name: string;
  email: string;
  email_daily: boolean;
  time_budget: string;
  daily_on_hand: string;
  timezone: string;
  kid_friendly: boolean;
  daily_hour: number;
  allergens: string[];
  bake_type: string;
  bake_flavor: string;
}

function localDate(timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(new Date());
  }
}

function localHour(timezone: string): number {
  try {
    return parseInt(
      new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false }).format(new Date()),
      10,
    ) % 24;
  } catch {
    return new Date().getUTCHours();
  }
}

/** Generate (or regenerate) today's recipe for one user. Idempotent per date. */
export async function generateDailyFor(
  userId: string,
  opts: { force?: boolean; sendMail?: boolean } = {},
): Promise<{ recipe: GeneratedRecipe & { id: string; cuisine: string }; alreadyExisted: boolean }> {
  await ensureBakingColumns();
  const profile = await queryOne<ProfileRow>(
    `SELECT p.user_id, p.name, u.email, p.email_daily, p.cuisines, p.diets, p.allergies,
            p.skill, p.time_budget, p.goal, p.daily_on_hand, p.timezone, p.kid_friendly,
            p.daily_hour, p.allergens, p.bake_type, p.bake_flavor
       FROM profiles p JOIN users u ON u.id = p.user_id
      WHERE p.user_id = $1 AND u.status = 'active'`,
    [userId],
  );
  if (!profile) throw new Error('profile_not_found');

  // If the user has "Baking" among their favourite cuisines, let the daily lean
  // into baking and honour their Baking-studio picks when it does.
  const wantsBaking = (profile.cuisines ?? []).includes('Baking');

  const forDate = localDate(profile.timezone);

  let full: (GeneratedRecipe & { id: string; cuisine: string }) | null = null;
  let alreadyExisted = false;
  let alreadyEmailed = false;

  if (!opts.force) {
    const existing = await queryOne<{ recipe_id: string; emailed_at: string | null }>(
      `SELECT recipe_id, emailed_at FROM daily_recipes WHERE user_id = $1 AND for_date = $2`,
      [userId, forDate],
    );
    if (existing) {
      const r = await queryOne<RecipeShape>(`SELECT * FROM recipes WHERE id = $1`, [existing.recipe_id]);
      if (r) {
        full = rowToRecipe(r);
        alreadyExisted = true;
        alreadyEmailed = !!existing.emailed_at;
      }
    }
  }

  if (!full) {
    const generated = await generateRecipe({
      kind: 'daily',
      userId,
      profile: { ...profile, allergies: combineAllergies(profile.allergies, profile.allergens) },
      hints: await buildPreferenceHints(userId),
      params: {
        purpose: 'daily personalized recipe of the day, surprise and delight',
        cuisine: 'Surprise me',
        skill: profile.skill,
        timeBudget: profile.time_budget,
        ingredientsUsuallyOnHand: profile.daily_on_hand || 'typical pantry',
        kidFriendly: profile.kid_friendly,
        ...(wantsBaking ? { bakeType: profile.bake_type || undefined, bakeFlavor: profile.bake_flavor || undefined } : {}),
      },
    });

    // Both writes go through the transaction's own client, so a failure on the
    // second can't leave a recipe behind that no day points at.
    const recipeRow = await tx(async (client) => {
      const row = await insertGeneratedRecipe(userId, 'daily', generated, undefined, client);
      await client.query(
        `INSERT INTO daily_recipes (user_id, for_date, recipe_id) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, for_date) DO UPDATE SET recipe_id = EXCLUDED.recipe_id, emailed_at = NULL`,
        [userId, forDate, row.id],
      );
      return row;
    });
    full = { ...generated, id: recipeRow.id, cuisine: recipeRow.cuisine };
  }

  // Mail whenever today's recipe hasn't gone out yet — including one the user
  // generated in the app before their delivery hour, or one whose earlier send
  // failed (the next sweep retries it).
  if (opts.sendMail && !alreadyEmailed && profile.email_daily && profile.email && (await mayReceiveEmail(userId))) {
    try {
      const viewUrl = `${config.publicOrigin}/recipe/${full.id}`;
      const mail = renderDailyEmail(profile.name, full, viewUrl);
      await sendEmail({ to: profile.email, ...mail });
      await query(`UPDATE daily_recipes SET emailed_at = now() WHERE user_id = $1 AND for_date = $2`, [userId, forDate]);
    } catch (err) {
      logger.error({ err: String(err), userId }, 'Daily email send failed');
    }
  }
  return { recipe: full, alreadyExisted };
}

interface RecipeShape {
  id: string;
  title: string;
  cuisine: string;
  mins: number;
  time_label: string;
  difficulty: string;
  description: string;
  tags: string[];
  ingredients: string[];
  steps: string[];
  nutrition: Record<string, unknown>;
}
function rowToRecipe(r: RecipeShape): GeneratedRecipe & { id: string; cuisine: string } {
  return {
    id: r.id, title: r.title, cuisine: r.cuisine, mins: r.mins, time: r.time_label,
    difficulty: r.difficulty as GeneratedRecipe['difficulty'], desc: r.description,
    tags: r.tags, ingredients: r.ingredients, steps: r.steps, nutrition: r.nutrition as GeneratedRecipe['nutrition'],
  };
}

// The sweep runs inside a 60s function. Stop *starting* work well before
// that — a generation in flight needs room to finish — and let the next hourly
// run pick up whoever is left.
const SWEEP_START_BUDGET_MS = 25_000;
const SWEEP_CONCURRENCY = 3;

/**
 * Cron sweep: generate + email today's recipe for every user with daily email
 * on who hasn't been sent one for their local date. Idempotent — safe to run
 * on any schedule. Users are handled a few at a time; anyone not reached
 * within the time budget is reported as `deferred` and served by the next run.
 */
export async function runDailySweep(): Promise<{ processed: number; candidates: number; deferred: number }> {
  const started = Date.now();
  const candidates = await query<{ user_id: string; timezone: string; daily_hour: number }>(
    `SELECT p.user_id, p.timezone, p.daily_hour FROM profiles p JOIN users u ON u.id = p.user_id
      WHERE p.email_daily = TRUE AND u.status = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM daily_recipes d
           WHERE d.user_id = p.user_id AND d.emailed_at > now() - interval '10 hours')
      ORDER BY p.user_id`,
  );
  // Only deliver once the user's local time has reached their chosen hour.
  const due = candidates.filter((c) => localHour(c.timezone) >= (c.daily_hour ?? 8));
  // Start somewhere different each run so the same users aren't always last.
  const offset = due.length ? Math.floor(started / 3_600_000) % due.length : 0;
  const queue = [...due.slice(offset), ...due.slice(0, offset)];

  let processed = 0;
  const worker = async (): Promise<void> => {
    while (queue.length && Date.now() - started < SWEEP_START_BUDGET_MS) {
      const c = queue.shift()!;
      try {
        const forDate = localDate(c.timezone);
        const done = await queryOne(`SELECT 1 FROM daily_recipes WHERE user_id = $1 AND for_date = $2 AND emailed_at IS NOT NULL`, [c.user_id, forDate]);
        if (done) continue;
        await generateDailyFor(c.user_id, { force: false, sendMail: true });
        processed++;
      } catch (err) {
        logger.error({ err: String(err), userId: c.user_id }, 'Daily sweep failed for user');
      }
    }
  };
  await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));

  const deferred = queue.length;
  logger.info({ processed, candidates: candidates.length, due: due.length, deferred }, 'Daily sweep complete');
  return { processed, candidates: candidates.length, deferred };
}
