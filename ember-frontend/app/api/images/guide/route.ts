import { z } from 'zod';
import { route, requireUser, readBody, json, notFound } from '@/lib/server/http';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { getVisibleRecipe } from '@/lib/server/services/recipes';
import { getShotList, prepareShotList } from '@/lib/server/services/visualGuide';
import { resolveKitchenSet } from '@/lib/server/services/images';
import { config } from '@/lib/server/config';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Prepare a recipe's visual guide before its step photos are requested: plan
 * one shot per step (once per recipe) and make sure the shared kitchen-set
 * reference exists. The step-image requests that follow are fired in parallel,
 * so doing this first means they all find the same plan instead of each
 * falling back to guesswork.
 *
 * Always succeeds — `planned: false` just means the photos will use the
 * simpler keyword-based prompts.
 */
export const POST = route(async (req: NextRequest) => {
  const u = requireUser(req);
  const { recipeId } = await readBody(req, z.object({ recipeId: z.string().uuid() }));
  const recipe = await getVisibleRecipe(u.id, recipeId);
  if (!recipe) throw notFound('Recipe not found');

  // Planning is only worth paying for when the photos come from Gemini.
  if (!config.geminiEnabled) return json({ planned: false, provider: 'pollinations' });

  let shots = await getShotList(recipe);
  if (!shots) {
    // Planning is one language-model call per recipe; cap how many new
    // recipes one account can have planned in a day.
    const allowed = await assertRateLimit(`guide:${u.id}`, 40, 86_400).then(() => true, () => false);
    if (allowed) [shots] = await Promise.all([prepareShotList(recipe, u.id), resolveKitchenSet()]);
  } else {
    await resolveKitchenSet();
  }
  return json({ planned: !!shots, provider: 'gemini' });
});
