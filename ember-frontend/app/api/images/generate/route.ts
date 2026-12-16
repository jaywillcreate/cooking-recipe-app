import { z } from 'zod';
import { route, requireUser, readBody, json, notFound, tooMany, type AuthedUser } from '@/lib/server/http';
import { assertRateLimit, hitRateLimit, peekRateLimit } from '@/lib/server/services/rateLimit';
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
import { recipeImagePrompt, stepImagePrompt, analyzeStep, pollinationsUrl, hashId, HERO_CACHE_VERSION, STEP_CACHE_VERSION } from '@/lib/tokens';
import { shotPrompt, shotBrief, heroBrief } from '@/lib/stepShots';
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

// Daily per-user cap on photos Gemini actually made. It counts results, not
// requests: a failed or cached image costs nothing and shouldn't use up the
// allowance. Admin accounts are exempt so the site can always be checked.
const madeBucket = (userId: string): string => `img:made:${userId}`;

async function spendGuard(u: AuthedUser): Promise<void> {
  if (!config.geminiEnabled || u.role === 'admin') return;
  if ((await peekRateLimit(madeBucket(u.id))) >= config.geminiImageDailyLimit) {
    throw tooMany(`You've reached today's limit of ${config.geminiImageDailyLimit} new photos — existing ones still show, and the limit resets within 24 hours.`);
  }
}
// Every Gemini generation is billed — including a photo the checker rejected.
const countMade = (u: AuthedUser, generations: number): Promise<unknown> =>
  generations > 0 ? hitRateLimit(madeBucket(u.id), 86_400, generations).catch(() => undefined) : Promise.resolve();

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
    // Over the daily cap: keep showing the image we have rather than erroring.
    if (cached) {
      const capped = await spendGuard(u).then(() => false, () => true);
      if (capped) return json(cached);
    } else {
      await spendGuard(u);
    }
    const entry = await resolveGeneratedImage(anchorCacheKey, anchorPrompt, { width: 1024, height: 576 }, {
      aspectRatio: '16:9',
      upgrade: true,
      check: { kind: 'hero', brief: heroBrief(recipe.title, recipe.cuisine, recipe.description), userId: u.id },
    });
    await countMade(u, entry?.generations ?? 0);
    if (!entry) return json({ url: `/api/img/recipe/${recipeId}`, provider: 'pollinations' });
    const { generations: _g, ...served } = entry;
    return json(served);
  }

  // ── Method step (supports feedback-driven regeneration) ─────────────────────
  const stepText = recipe.steps?.[stepIndex];
  if (!stepText) throw notFound('Step not found');

  // The planned shot for this step, when the guide has been prepared
  // (POST /api/images/guide); otherwise the keyword heuristic.
  const shot = (await getShotList(recipe))?.[stepIndex] ?? null;
  // Without a plan, a plating step still has to show THIS recipe's dish, not
  // whatever the step's few words suggest ("finish with cilantro and lime").
  const plated = shot?.plated ?? analyzeStep(stepText).plated;
  const dishLine = !shot && plated && recipe.description ? ` The finished dish being plated: ${recipe.description}` : '';
  const basePrompt = shot ? shotPrompt(shot) : stepImagePrompt(recipe.cuisine, stepText) + dishLine;
  const brief = shot ? shotBrief(shot) : `Step: ${stepText}${dishLine ? `\nFinished plate: ${recipe.description}` : ''}`;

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

  // A failed lookup here must not take the photo down with it.
  let { rev, correction } = await getImageRevision(revKey).catch(() => ({ rev: 0, correction: null as string | null }));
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

  await spendGuard(u);
  // A correction edits the previous attempt rather than starting from nothing.
  const previous = rev > 0 ? await peekCachedImage(keyFor(rev - 1)) : null;
  const made = await resolveStepImage({
    cacheKey: effectiveKey,
    stepPrompt,
    heroCacheKey: anchorCacheKey,
    plated,
    previousUrl: previous?.provider === 'gemini' ? previous.url : null,
    force: !!regenerate,
    check: { kind: 'step', brief: rev > 0 && correction ? `${brief}\nCorrections the cook asked for: ${correction}` : brief, userId: u.id },
  });
  await countMade(u, made.generations);
  const entry = made.entry;
  if (entry) return json({ ...entry, rev });
  const direct = lastResort(effectiveKey);
  return json({ url: direct, provider: direct ? 'pollinations' : 'none', rev });
});
