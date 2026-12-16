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

const schema = z.object({
  recipeId: z.string().uuid(),
  // 'plan' writes the recipe's shot list; 'set' makes sure the shared
  // kitchen-set reference photo exists. They are separate calls so that
  // neither a slow language model nor a slow image model can use up the
  // other's time in one request.
  part: z.enum(['plan', 'set']).default('plan'),
});

/**
 * Prepare a recipe's visual guide before its step photos are requested. The
 * step requests that follow are fired in parallel, so preparing first means
 * they all find the same plan (and the same kitchen) instead of guessing.
 *
 * Always answers 200 for a visible recipe — `ok: false` just means that part
 * wasn't ready and the photos will be made without it.
 */
export const POST = route(async (req: NextRequest) => {
  const u = requireUser(req);
  const { recipeId, part } = await readBody(req, schema);
  const recipe = await getVisibleRecipe(u.id, recipeId);
  if (!recipe) throw notFound('Recipe not found');

  // Neither part is worth paying for when the photos won't come from Gemini.
  if (!config.geminiEnabled) return json({ part, ok: false, provider: 'pollinations' });

  if (part === 'set') {
    return json({ part, ok: !!(await resolveKitchenSet()), provider: 'gemini' });
  }

  let shots = await getShotList(recipe);
  if (!shots) {
    // Planning is one language-model call per recipe; cap how many new
    // recipes one account can have planned in a day.
    const allowed = await assertRateLimit(`guide:${u.id}`, 40, 86_400).then(() => true, () => false);
    if (allowed) shots = await prepareShotList(recipe, u.id);
  }
  return json({ part, ok: !!shots, provider: 'gemini' });
});
