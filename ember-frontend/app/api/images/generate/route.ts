import { z } from 'zod';
import { route, requireUser, readBody, json, notFound } from '@/lib/server/http';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { getVisibleRecipe } from '@/lib/server/services/recipes';
import {
  peekCachedImage,
  needsGeneration,
  resolveGeneratedImage,
  resolveStepImage,
  optimizeStored,
  getImageRevision,
  bumpImageRevision,
  recordImageFeedback,
  buildCorrection,
  getGlobalStepCorrection,
} from '@/lib/server/services/images';
import { getShotList } from '@/lib/server/services/visualGuide';
import { config } from '@/lib/server/config';
import { recipeImagePrompt, stepImagePrompt, pollinationsUrl, hashId, HERO_CACHE_VERSION, STEP_CACHE_VERSION } from '@/lib/tokens';
import { shotPrompt } from '@/lib/stepShots';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // image generation can take a while

// Cap feedback-driven regenerations per image so spend stays bounded.
const MAX_REVISIONS = 4;

const schema = z.object({
  recipeId: z.string().uuid(),
  stepIndex: z.number().int().min(0).max(49).optional(),
  // Feedback-driven regeneration of a step image.
  regenerate: z.boolean().optional(),
  feedback: z
    .object({
      tags: z.array(z.string().max(40)).max(8).optional(),
      note: z.string().max(300).optional(),
    })
    .optional(),
});

const spendGuard = (userId: string): Promise<void> =>
  config.geminiEnabled
    ? assertRateLimit(`img:day:${userId}`, config.geminiImageDailyLimit, 86_400, 'Daily image-generation limit reached.')
    : Promise.resolve();

/**
 * Resolve a durable image URL for a recipe's hero dish or a single method step.
 * For steps, `regenerate` produces an improved image from user feedback: the
 * correction is stored and applied to a new revision, so the fix persists.
 *
 * `url` is null when a step photo couldn't be made — the guide shows a retry
 * rather than a stand-in picture that might show the wrong thing. `provider`
 * reports who actually made the image.
 */
export const POST = route(async (req: NextRequest) => {
  const u = requireUser(req);
  await assertRateLimit(`img:burst:${u.id}`, 90, 60, 'Too many image requests — try again shortly.');

  const { recipeId, stepIndex, regenerate, feedback } = await readBody(req, schema);
  const recipe = await getVisibleRecipe(u.id, recipeId);
  if (!recipe) throw notFound('Recipe not found');

  const anchorPrompt = recipeImagePrompt(recipe.title, recipe.cuisine, recipe.description);
  const anchorCacheKey = `recipe:${recipeId}:${HERO_CACHE_VERSION}`;

  // ── Recipe hero ────────────────────────────────────────────────────────────
  if (stepIndex === undefined) {
    if (recipe.photo_url) return json({ url: recipe.photo_url, provider: 'user' });
    const cached = await peekCachedImage(anchorCacheKey);
    // A hero made by the fallback generator is upgraded here, one viewed
    // recipe at a time, once Gemini is available.
    if (cached && !needsGeneration(cached)) return json(await optimizeStored(anchorCacheKey, cached));
    await spendGuard(u.id);
    const entry = await resolveGeneratedImage(anchorCacheKey, anchorPrompt, { width: 1024, height: 576 }, { aspectRatio: '16:9', upgrade: true });
    return json(entry ?? { url: `/api/img/recipe/${recipeId}`, provider: 'pollinations' });
  }

  // ── Method step (supports feedback-driven regeneration) ─────────────────────
  const stepText = recipe.steps?.[stepIndex];
  if (!stepText) throw notFound('Step not found');

  // The planned shot for this step, when the guide has been prepared
  // (POST /api/images/guide); otherwise the keyword heuristic.
  const shot = (await getShotList(recipe))?.[stepIndex] ?? null;
  const basePrompt = shot ? shotPrompt(shot) : stepImagePrompt(recipe.cuisine, stepText);

  const baseKey = `step:${recipeId}:${stepIndex}:${STEP_CACHE_VERSION}`;
  // Catalogue recipes are shared by everyone, so one person's "regenerate with
  // this note" must not repaint the image every other cook sees: revisions of
  // a shared recipe's steps are kept per user. Your own recipes keep one chain.
  const revKey = recipe.owner_id ? baseKey : `${baseKey}:u:${u.id}`;

  // Fold recurring site-wide feedback into every NEW step generation. It is
  // deliberately not part of the cache key: keyed in, a change in the most
  // common complaint would silently re-bill every step photo on the site.
  const global = await getGlobalStepCorrection();
  const groundedBase = global.text ? `${basePrompt} ${global.text}` : basePrompt;
  // An image made without a plan is kept apart, so it's replaced by the
  // planned shot as soon as one exists instead of being served forever.
  const planPart = shot ? '' : ':h';

  let { rev, correction } = await getImageRevision(revKey);
  const keyFor = (r: number): string => (r > 0 ? `${revKey}${planPart}#r${r}` : `${baseKey}${planPart}`);

  // Without Gemini the only generator is Pollinations; if even its server-side
  // fetch fails, hand the browser the direct URL (the old behaviour).
  const lastResort = (key: string): string | null =>
    config.geminiEnabled ? null : pollinationsUrl(groundedBase, 768, 512, hashId(key));

  if (regenerate) {
    // Serve the current best once the revision cap is hit, rather than spend more.
    if (rev >= MAX_REVISIONS) {
      const cur = await peekCachedImage(keyFor(rev));
      return json({ url: cur?.url ?? lastResort(keyFor(rev)), provider: cur?.provider ?? 'none', rev, capped: true });
    }
    correction = buildCorrection(feedback?.tags ?? [], feedback?.note, correction);
    rev += 1;
    await bumpImageRevision(revKey, rev, correction);
    await recordImageFeedback({ baseKey, recipeId, stepIndex, userId: u.id, vote: -1, tags: feedback?.tags ?? [], note: feedback?.note ?? null });
  }

  const effectiveKey = keyFor(rev);
  const stepPrompt =
    rev > 0 && correction
      ? `${groundedBase}\n\nCorrections from the cook who is following this recipe — fix exactly these problems and keep everything else: ${correction}.`
      : groundedBase;

  // Normal load: serve the cache. Regeneration always generates the new revision.
  const cached = regenerate ? null : await peekCachedImage(effectiveKey);
  if (cached && !needsGeneration(cached)) return json({ ...cached, rev });

  await spendGuard(u.id);
  // A correction edits the previous attempt rather than starting from nothing.
  const previous = rev > 0 ? await peekCachedImage(keyFor(rev - 1)) : null;
  const entry = await resolveStepImage({
    cacheKey: effectiveKey,
    stepPrompt,
    heroCacheKey: anchorCacheKey,
    plated: shot?.plated ?? false,
    previousUrl: previous?.provider === 'gemini' ? previous.url : null,
    force: !!regenerate,
  });
  if (entry) return json({ ...entry, rev });
  const direct = lastResort(effectiveKey);
  return json({ url: direct, provider: direct ? 'pollinations' : 'none', rev });
});
