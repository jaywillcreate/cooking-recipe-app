import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { queryOne } from '@/lib/server/db';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { peekCachedImage, resolveGeneratedImage, optimizeStored, thumbFor, socialImageFor, type ImageEntry } from '@/lib/server/services/images';
import { clientIp } from '@/lib/server/http';
import { recipeImagePrompt, hashId, accentFor, HERO_CACHE_VERSION } from '@/lib/tokens';
import { heroBrief } from '@/lib/stepShots';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // generation + photo check (+ one corrected retry)

/**
 * Public image proxy for a recipe's dish photo. Browsers hit THIS (same-origin,
 * cookie-free, usable as <img src> or CSS background) instead of an image
 * provider directly — so the provider's per-IP rate limits never break a
 * gallery of thumbnails. Resolves to a cached Vercel Blob URL (302), generating
 * it once via Gemini / server-side Pollinations on a cache miss, and falls back
 * to a tinted placeholder so a card is never blank.
 *
 * Recipe images are non-sensitive (derived from the public title/cuisine, and
 * the underlying Blob URLs are public anyway), so this route is unauthenticated
 * — gated only by an IP rate limit. It never exposes user-uploaded photos.
 */
export async function GET(req: NextRequest, { params }: { params: { id: string } }): Promise<Response> {
  const id = z.string().uuid().safeParse(params.id);
  if (!id.success) return placeholder('American');

  try {
    const recipe = await queryOne<{ title: string; cuisine: string; description: string | null }>(
      `SELECT title, cuisine, description FROM recipes WHERE id = $1`,
      [id.data],
    );
    if (!recipe) return placeholder('American');

    // One 16:9 image serves the page hero, cards and social previews (it used
    // to be generated twice — once more for the 1200×630 share image). Cards
    // ask for `?s=thumb` and get a ~512px copy instead of the full frame.
    const thumb = req.nextUrl.searchParams.get('s') === 'thumb';
    const social = req.nextUrl.searchParams.get('og') === '1';
    const variant = async (e: ImageEntry): Promise<string> =>
      thumb ? thumbFor(cacheKey, e) : social ? socialImageFor(cacheKey, e) : (await optimizeStored(cacheKey, e)).url;
    const size = { width: 1024, height: 576 };
    const cacheKey = `recipe:${id.data}:${HERO_CACHE_VERSION}`;

    // Fast path: already generated → redirect straight to the CDN.
    const cached = await peekCachedImage(cacheKey);
    if (cached) return redirectToImage(await variant(cached));

    // Cache miss → generate once (rate-limited per IP as a spend/abuse guard).
    await assertRateLimit(`imgproxy:${clientIp(req)}`, 120, 3600, 'Image rate limit');
    const entry = await resolveGeneratedImage(cacheKey, recipeImagePrompt(recipe.title, recipe.cuisine, recipe.description), size, {
      aspectRatio: '16:9',
      check: { kind: 'hero', brief: heroBrief(recipe.title, recipe.cuisine, recipe.description) },
    });
    if (!entry) return placeholder(recipe.cuisine, size);
    return redirectToImage(await variant(entry));
  } catch {
    return placeholder('American');
  }
}

/** 302 to the Blob URL, with a cached redirect so repeat views skip this route. */
function redirectToImage(url: string): Response {
  return new NextResponse(null, {
    status: 302,
    headers: {
      Location: url,
      'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
    },
  });
}

/** Deterministic cuisine-tinted gradient SVG shown when generation isn't available. */
function placeholder(cuisine: string, size: { width: number; height: number } = { width: 600, height: 400 }): Response {
  const a = accentFor(cuisine);
  const seed = hashId(cuisine);
  const { width, height } = size;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 600 400" preserveAspectRatio="none">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${a}" stop-opacity="0.28"/>
      <stop offset="1" stop-color="${a}" stop-opacity="0.55"/>
    </linearGradient></defs>
    <rect width="600" height="400" fill="#efe7d8"/>
    <rect width="600" height="400" fill="url(#g)"/>
    <circle cx="${120 + (seed % 360)}" cy="${80 + (seed % 240)}" r="140" fill="${a}" opacity="0.10"/>
  </svg>`;
  return new NextResponse(svg, {
    headers: {
      'Content-Type': 'image/svg+xml',
      // Short cache so it upgrades to the real image once one can be generated.
      'Cache-Control': 'public, max-age=300',
    },
  });
}
