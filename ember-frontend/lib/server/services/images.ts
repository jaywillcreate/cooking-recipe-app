import 'server-only';
import crypto from 'node:crypto';
import { put, del } from '@vercel/blob';
import { query, queryOne } from '../db';
import { config } from '../config';
import { logger } from '../logger';
import { hitRateLimit } from './rateLimit';
import { pollinationsUrl, hashId, STEP_IMAGE_ISSUES } from '@/lib/tokens';
import { KITCHEN_SET_PROMPT, referenceLegend } from '@/lib/stepShots';
import { checkImage, type CheckSpec } from './imageCheck';

/**
 * Recipe & step imagery, resolved to a durable Vercel Blob URL and cached in
 * Postgres so each image is generated at most once and then served from the CDN.
 *
 * Providers, in order of preference:
 *   1. Gemini native image generation ("Nano Banana"; model set by
 *      config.geminiImageModel) — when GEMINI_API_KEY is set.
 *      Step images are generated image-to-image against the recipe's hero photo
 *      so the whole method reads as one consistent kitchen.
 *   2. Pollinations — fetched SERVER-SIDE (never from the visitor's browser,
 *      which its per-IP anonymous limit now throttles) with retry, and cached.
 *
 * Everything is generated server-side and stored in Blob, so the client never
 * talks to an image provider directly. Nothing here throws to the request path;
 * on total failure the resolver returns null and the caller shows a placeholder.
 */

const GEMINI_TIMEOUT_MS = 40_000;
const POLLINATIONS_TIMEOUT_MS = 35_000;
const MAX_REFERENCE_BYTES = 5 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const DEFAULT_SIZE = { width: 600, height: 400 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The Vercel Blob read/write token. Normally `BLOB_READ_WRITE_TOKEN`, but when a
 * store is connected with a custom env-var prefix Vercel names it
 * `<PREFIX>_BLOB_READ_WRITE_TOKEN` — the SDK only auto-reads the unprefixed
 * name, so we detect either and pass it explicitly.
 */
export function blobToken(): string | undefined {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN;
  const key = Object.keys(process.env).find((k) => k.endsWith('BLOB_READ_WRITE_TOKEN'));
  return key ? process.env[key] : undefined;
}

// Create the cache table lazily (once per warm instance) so the feature works
// without a separate migration step on the user's push-to-Vercel deploy flow.
let ensured: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!ensured) {
    // One statement per call — our query() helper passes a params array, which
    // makes pg use the extended protocol (no multi-statement support).
    ensured = (async () => {
      await query(
        `CREATE TABLE IF NOT EXISTS generated_images (
           cache_key  TEXT PRIMARY KEY,
           url        TEXT NOT NULL,
           provider   TEXT NOT NULL,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
      await query(
        `CREATE TABLE IF NOT EXISTS image_revisions (
           base_key   TEXT PRIMARY KEY,
           rev        INT NOT NULL DEFAULT 0,
           correction TEXT,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
      await query(
        `CREATE TABLE IF NOT EXISTS image_feedback (
           id         BIGSERIAL PRIMARY KEY,
           base_key   TEXT NOT NULL,
           recipe_id  UUID,
           step_index INT,
           user_id    UUID,
           vote       SMALLINT NOT NULL,
           tags       TEXT[] NOT NULL DEFAULT '{}',
           note       TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
      await query(`CREATE INDEX IF NOT EXISTS idx_image_feedback_base ON image_feedback(base_key)`);
    })().catch((err) => {
      ensured = null; // allow a retry on the next call
      throw err;
    });
  }
  return ensured;
}

interface GeminiPart {
  /** Newer models emit interim "thought" images before the final one — never use those. */
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
}
interface InlineImage {
  data: string; // base64
  mime: string;
}
interface Generated {
  buffer: Buffer;
  mime: string;
}
interface Size {
  width: number;
  height: number;
}

// ─── Gemini (Nano Banana) ────────────────────────────────────────────────────

interface GeminiOpts {
  /** Model to use — defaults to the hero model. */
  model?: string;
  /** Images the prompt refers to, in the order it names them ("the first reference image…"). */
  references?: InlineImage[];
  /** Output frame. Always set — with a reference attached the model otherwise copies the reference's shape. */
  aspectRatio?: string;
}

/**
 * Models to fall back to, in order, when the configured one can't be used with
 * this API key (not enabled for the project, not served on this API version,
 * retired). A wrong or unavailable model name must degrade to an older image
 * model — not silently switch the whole site to no images.
 */
const FALLBACK_MODELS = ['gemini-3.1-flash-image', 'gemini-2.5-flash-image'];
const API_VERSIONS = ['v1beta', 'v1'] as const;
type ApiVersion = (typeof API_VERSIONS)[number];

// What worked last time for a requested model (per warm instance), so the
// probing below happens once rather than on every image.
const resolvedRoute = new Map<string, { model: string; version: ApiVersion; rich: boolean; at: number }>();
const ROUTE_TTL_MS = 60 * 60 * 1000;

/** The model + API version that most recently produced an image for `requested` (for diagnostics). */
export function geminiRouteFor(requested: string = config.geminiImageModel): { model: string; version: string } | null {
  const r = resolvedRoute.get(requested);
  return r ? { model: r.model, version: r.version } : null;
}

// A billing or key refusal (402 credits depleted, 401 bad key) applies to every
// model on the account, so there is nothing to probe: stop calling Gemini for
// a while (per warm instance) instead of sending a request per image that is
// certain to be refused.
const ACCOUNT_REFUSALS = new Set([401, 402]);
let geminiPausedUntil = 0;
let geminiPauseReason: string | null = null;

/** Why Gemini calls are paused right now, if they are (for diagnostics). */
export function geminiPause(): { until: number; reason: string } | null {
  return Date.now() < geminiPausedUntil && geminiPauseReason ? { until: geminiPausedUntil, reason: geminiPauseReason } : null;
}

async function generateWithGemini(prompt: string, opts: GeminiOpts = {}): Promise<Generated | null> {
  const key = config.geminiApiKey;
  if (!key) return null;
  if (Date.now() < geminiPausedUntil) return null;
  const accountRefused = (status: number): boolean => {
    if (!ACCOUNT_REFUSALS.has(status)) return false;
    geminiPausedUntil = Date.now() + 10 * 60 * 1000;
    geminiPauseReason = status === 402 ? 'Google AI Studio credits are depleted (402)' : 'Gemini rejected the API key (401)';
    logger.error({ status }, `${geminiPauseReason} — pausing image generation for 10 minutes`);
    return true;
  };

  const parts: unknown[] = [];
  for (const ref of opts.references ?? []) parts.push({ inlineData: { mimeType: ref.mime, data: ref.data } });
  parts.push({ text: prompt });

  const requested = opts.model ?? config.geminiImageModel;
  // Richest request: explicit IMAGE modality, the frame we want at the
  // configured resolution, and a low thinking level to keep latency down.
  const richConfig = {
    responseModalities: ['IMAGE'],
    imageConfig: { aspectRatio: opts.aspectRatio ?? '4:3', imageSize: config.geminiImageSize },
    thinkingConfig: { thinkingLevel: config.geminiThinkingLevel },
  };
  // Older models reject imageSize/thinkingConfig; they still take the frame.
  const plainConfig = { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: opts.aspectRatio ?? '4:3' } };

  const known = resolvedRoute.get(requested);
  if (known && Date.now() - known.at < ROUTE_TTL_MS) {
    const r = await callGemini(key, known.model, known.version, parts, known.rich ? richConfig : plainConfig);
    if (r.image) return r.image;
    if (accountRefused(r.status)) return null;
    if (r.slow) return null; // no time left in the request to probe alternatives
    resolvedRoute.delete(requested); // it stopped working — probe again below
  }

  // Probe: each refusal comes back in well under a second, so walking the
  // candidates is cheap. Stop as soon as something is slow (a timeout or a
  // real generation that returned nothing) — that isn't a routing problem.
  const started = Date.now();
  const models = [requested, ...FALLBACK_MODELS.filter((m) => m !== requested)];
  for (const model of models) {
    versions: for (const version of API_VERSIONS) {
      for (const rich of [true, false]) {
        if (Date.now() - started > 12_000) return null;
        const r = await callGemini(key, model, version, parts, rich ? richConfig : plainConfig);
        if (r.image) {
          resolvedRoute.set(requested, { model, version, rich, at: Date.now() });
          if (model !== requested) {
            logger.warn({ requested, using: model, version }, 'Configured Gemini image model is unavailable — using a fallback model');
          }
          return r.image;
        }
        if (accountRefused(r.status)) return null;
        if (r.slow) return null;
        // 404 = this model isn't served on this API version: the other config won't help.
        if (r.status === 404) break;
        // 429 = out of quota for this model: don't hammer it, move to the next model.
        if (r.status === 429) break versions;
      }
    }
  }
  return null;
}

interface GeminiCall {
  image: Generated | null;
  /** HTTP status of a refusal (0 when the request itself failed). */
  status: number;
  /** True when the call ran long enough that retrying would blow the request budget. */
  slow: boolean;
}

async function callGemini(
  key: string,
  model: string,
  version: ApiVersion,
  parts: unknown[],
  generationConfig: Record<string, unknown>,
): Promise<GeminiCall> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEMINI_TIMEOUT_MS);
  const started = Date.now();
  const done = (image: Generated | null, status: number): GeminiCall => ({ image, status, slow: Date.now() - started > 8_000 });
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/${version}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts }], generationConfig }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      logger.warn({ status: res.status, model, version, body: text }, 'Gemini image request refused');
      return done(null, res.status);
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: GeminiPart[] } }[] };
    for (const part of data.candidates?.[0]?.content?.parts ?? []) {
      if (part.thought) continue;
      const inline = part.inlineData ?? part.inline_data;
      const b64 = inline?.data;
      if (b64) {
        const mime = (part.inlineData?.mimeType ?? part.inline_data?.mime_type ?? 'image/png').toLowerCase();
        return done({ buffer: Buffer.from(b64, 'base64'), mime: EXT[mime] ? mime : 'image/png' }, 200);
      }
    }
    logger.warn({ model, version }, 'Gemini image response contained no image part');
    return { image: null, status: 200, slow: true }; // a real generation that produced nothing — don't loop on it
  } catch (err) {
    logger.warn({ err: String(err), model, version }, 'Gemini image generation errored');
    return { image: null, status: 0, slow: true };
  } finally {
    clearTimeout(timer);
  }
}

interface Checked {
  img: Generated | null;
  /** Gemini images actually generated (each is billed, passed or not). */
  generations: number;
  /** Why the last attempt was rejected, when it was. */
  issues?: string[];
}

/**
 * Generate, then have the photo checked against its brief by a vision model;
 * one corrected retry if it fails (time permitting). `strict` (step photos): a
 * photo that fails twice is not returned, since a wrong step photo teaches the
 * wrong thing. Otherwise (heroes) the corrected second attempt is kept, as a
 * card with no picture helps nobody.
 */
async function generateChecked(
  prompt: string,
  gopts: GeminiOpts,
  check: CheckSpec | undefined,
  opts: { retryWithinMs: number; strict: boolean },
): Promise<Checked> {
  const started = Date.now();
  let attemptPrompt = prompt;
  let generations = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const img = await generateWithGemini(attemptPrompt, gopts);
    if (!img) return { img: null, generations };
    generations++;
    if (!check) return { img, generations };
    // The checker sees a 768px copy — plenty to judge, a fraction of the tokens.
    const verdict = await checkImage(await toWebp(img, 768, 78), check);
    if (verdict.pass) return { img, generations };
    logger.warn({ kind: check.kind, attempt, issues: verdict.issues }, 'Generated photo failed its check');
    if (attempt === 1 || Date.now() - started > opts.retryWithinMs) {
      return { img: opts.strict ? null : img, generations, issues: verdict.issues };
    }
    attemptPrompt =
      `${prompt}\n\nAn earlier attempt at this exact photo was rejected for these problems — this photo must get each of them right: ` +
      `${verdict.issues.join('; ')}.`;
  }
  return { img: null, generations };
}

// ─── Pollinations (server-side, cached) ──────────────────────────────────────

async function generateFromPollinations(prompt: string, size: Size, seed: number): Promise<Generated | null> {
  let url = pollinationsUrl(prompt, size.width, size.height, seed);
  if (config.pollinationsToken) url += `&token=${encodeURIComponent(config.pollinationsToken)}`;
  if (config.pollinationsReferrer) url += `&referrer=${encodeURIComponent(config.pollinationsReferrer)}`;

  // The anonymous tier allows very little concurrency per IP; retry 429s with backoff.
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), POLLINATIONS_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: config.pollinationsReferrer ? { Referer: `https://${config.pollinationsReferrer}` } : {},
      });
      if (res.status === 429) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      const ct = (res.headers.get('content-type') || '').split(';')[0]!.trim();
      if (!res.ok || !ct.startsWith('image/')) {
        logger.warn({ status: res.status, ct }, 'Pollinations image request failed');
        return null;
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      return { buffer, mime: EXT[ct] ? ct : 'image/jpeg' };
    } catch (err) {
      logger.warn({ err: String(err) }, 'Pollinations image generation errored');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// ─── Blob storage + cache ────────────────────────────────────────────────────

async function fetchAsInline(url: string): Promise<InlineImage | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_REFERENCE_BYTES) return null;
    const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    return { data: buf.toString('base64'), mime };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface ImageEntry {
  url: string;
  /** Who actually made the image — 'gemini' or 'pollinations'. */
  provider: string;
}

// ─── Delivery encoding ───────────────────────────────────────────────────────
// The image model hands back ~1.6 MB PNGs. Served as-is, a page of recipe
// cards is tens of megabytes. Everything is re-encoded once, at write time, to
// WebP at the largest size it is ever displayed — plus a small thumbnail for
// cards — so no per-view image optimisation is needed (or billed).

/** Longest display widths (CSS px × 2 for dense screens). */
const WIDTH = { hero: 1280, step: 960, thumb: 512, reference: 1024 } as const;
const THUMB = '@thumb';

type Sharp = (typeof import('sharp'))['default'];
let sharpLoad: Promise<Sharp | null> | null = null;
function loadSharp(): Promise<Sharp | null> {
  sharpLoad ??= import('sharp').then(
    (m) => m.default ?? (m as unknown as Sharp),
    (err) => {
      logger.warn({ err: String(err) }, 'sharp unavailable — images will be stored unoptimised');
      return null;
    },
  );
  return sharpLoad;
}

/** Re-encode to WebP no wider than `maxWidth`. Returns the input untouched if that isn't possible. */
async function toWebp(img: Generated, maxWidth: number, quality = 80): Promise<Generated> {
  try {
    const sharp = await loadSharp();
    if (!sharp) return img;
    const buffer = await sharp(img.buffer).rotate().resize({ width: maxWidth, withoutEnlargement: true }).webp({ quality }).toBuffer();
    return { buffer, mime: 'image/webp' };
  } catch (err) {
    logger.warn({ err: String(err) }, 'WebP encode failed — storing the original');
    return img;
  }
}

const EXT_OUT: Record<string, string> = { ...EXT, 'image/webp': 'webp' };

async function putBlob(img: Generated): Promise<string> {
  const { url } = await put(`ember/gen/${crypto.randomBytes(16).toString('hex')}.${EXT_OUT[img.mime] ?? 'png'}`, img.buffer, {
    access: 'public',
    contentType: img.mime,
    token: blobToken(),
    // Content is immutable (a new image gets a new random name) — let browsers and the CDN keep it for a year.
    cacheControlMaxAge: 31_536_000,
  });
  return url;
}

async function writeEntry(cacheKey: string, url: string, provider: string, replace: boolean): Promise<ImageEntry> {
  if (replace) {
    await query(
      `INSERT INTO generated_images (cache_key, url, provider) VALUES ($1, $2, $3)
       ON CONFLICT (cache_key) DO UPDATE SET url = EXCLUDED.url, provider = EXCLUDED.provider, created_at = now()`,
      [cacheKey, url, provider],
    );
    return { url, provider };
  }
  // If two requests raced, the first winner's URL stays; ours is a harmless orphan.
  await query(
    `INSERT INTO generated_images (cache_key, url, provider) VALUES ($1, $2, $3)
     ON CONFLICT (cache_key) DO NOTHING`,
    [cacheKey, url, provider],
  );
  return (await getCached(cacheKey)) ?? { url, provider };
}

/**
 * Store a freshly made image under `cacheKey`, encoded for delivery. With
 * `thumb`, a card-sized copy is stored alongside it under `<cacheKey>@thumb`.
 */
async function uploadAndCache(
  cacheKey: string,
  img: Generated,
  provider: string,
  opts: { replace?: boolean; maxWidth: number; thumb?: boolean },
): Promise<ImageEntry> {
  const main = await toWebp(img, opts.maxWidth);
  const entry = await writeEntry(cacheKey, await putBlob(main), provider, !!opts.replace);
  if (opts.thumb && main.mime === 'image/webp') {
    try {
      const small = await toWebp(img, WIDTH.thumb, 74);
      await writeEntry(cacheKey + THUMB, await putBlob(small), provider, true);
    } catch (err) {
      logger.warn({ err: String(err), cacheKey }, 'Thumbnail write failed');
    }
  }
  return entry;
}

async function getCached(cacheKey: string): Promise<ImageEntry | null> {
  return queryOne<ImageEntry>(`SELECT url, provider FROM generated_images WHERE cache_key = $1`, [cacheKey]);
}

async function fetchImage(url: string): Promise<Generated | null> {
  const inline = await fetchAsInline(url);
  return inline ? { buffer: Buffer.from(inline.data, 'base64'), mime: inline.mime } : null;
}

/**
 * Bring an image stored before delivery encoding existed (a raw PNG from the
 * model) up to date: re-encode it in place and give it a thumbnail. No image
 * model is involved — this only shrinks what is already there. Returns the
 * entry to serve.
 */
export async function optimizeStored(cacheKey: string, entry: ImageEntry): Promise<ImageEntry> {
  if (!/\.png(\?|$)/i.test(entry.url)) return entry;
  if (!(await acquireLease(`opt:${cacheKey}`, 60))) return entry; // someone else is on it
  try {
    const original = await fetchImage(entry.url);
    if (!original) return entry;
    const main = await toWebp(original, WIDTH.hero);
    if (main.mime !== 'image/webp') return entry;
    const updated = await writeEntry(cacheKey, await putBlob(main), entry.provider, true);
    await writeEntry(cacheKey + THUMB, await putBlob(await toWebp(original, WIDTH.thumb, 74)), entry.provider, true);
    // The megabyte original is no longer referenced — stop paying to store it.
    await del(entry.url, { token: blobToken() }).catch(() => undefined);
    return updated;
  } catch (err) {
    logger.warn({ err: String(err), cacheKey }, 'optimizeStored failed');
    return entry;
  } finally {
    await releaseLease(`opt:${cacheKey}`);
  }
}

/** The card-sized copy of a cached image, or the image itself when it has none (small fallback JPEGs). */
export async function thumbFor(cacheKey: string, entry: ImageEntry): Promise<string> {
  const current = await optimizeStored(cacheKey, entry);
  return (await getCached(cacheKey + THUMB))?.url ?? current.url;
}

/**
 * A JPEG copy for link previews. Not every app that unfurls a shared link
 * reads WebP, so the share image is kept in the one format they all do. Made
 * on first request by re-encoding the stored image — no image model involved.
 */
export async function socialImageFor(cacheKey: string, entry: ImageEntry): Promise<string> {
  const current = await optimizeStored(cacheKey, entry);
  if (!/\.webp(\?|$)/i.test(current.url)) return current.url; // already a JPEG/PNG
  const key = `${cacheKey}@og`;
  const existing = await getCached(key);
  if (existing) return existing.url;
  try {
    const sharp = await loadSharp();
    const src = sharp ? await fetchImage(current.url) : null;
    if (!sharp || !src) return current.url;
    const buffer = await sharp(src.buffer).resize({ width: 1200, withoutEnlargement: true }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    return (await writeEntry(key, await putBlob({ buffer, mime: 'image/jpeg' }), current.provider, true)).url;
  } catch (err) {
    logger.warn({ err: String(err), cacheKey }, 'socialImageFor failed');
    return current.url;
  }
}

// ─── One generation per image ────────────────────────────────────────────────
// The same image is often asked for twice at once (a recipe page requests its
// hero through the API while its <img> fallback hits the public proxy; two
// people open the same recipe). Without coordination both pay for it. A short
// lease in Postgres lets one request generate while the others wait for its
// result. It expires by itself if the holder dies.

async function acquireLease(name: string, seconds: number): Promise<boolean> {
  try {
    return (await hitRateLimit(`lease:${name}`, seconds)) === 1;
  } catch {
    return true; // never let the coordination layer block generation
  }
}
async function releaseLease(name: string): Promise<void> {
  await query(`DELETE FROM rate_limits WHERE bucket = $1`, [`lease:${name}`]).catch(() => undefined);
}
/** Wait for another request's generation of `cacheKey` to land. */
async function awaitOther(cacheKey: string, accept: (e: ImageEntry) => boolean, ms = 40_000): Promise<ImageEntry | null> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await sleep(1500);
    const hit = await getCached(cacheKey);
    if (hit && accept(hit)) return hit;
  }
  return getCached(cacheKey);
}

// When an upgrade attempt fails, stop trying for a while (per warm instance):
// otherwise every view of a stand-in image waits on a generator that is down.
let upgradesPausedUntil = 0;
const pauseUpgrades = (): void => {
  upgradesPausedUntil = Date.now() + 10 * 60 * 1000;
};

/** A cached stand-in that the real generator can now improve on. */
const isUpgradable = (e: ImageEntry | null): boolean =>
  !!e && e.provider !== 'gemini' && config.geminiEnabled && Date.now() >= upgradesPausedUntil;

// ─── Public resolvers ────────────────────────────────────────────────────────

/**
 * One-shot live check that the Gemini image API is reachable and returns an
 * image with the configured key/model. Does not upload or cache. For admin
 * diagnostics only.
 */
export async function testGeminiImage(): Promise<{ ok: boolean; detail: string }> {
  if (!config.geminiEnabled) return { ok: false, detail: 'GEMINI_API_KEY is not set' };
  try {
    const img = await generateWithGemini('a single red apple on a white plate, simple food photography');
    const paused = geminiPause();
    if (!img && paused) return { ok: false, detail: `${paused.reason} — add funds at aistudio.google.com; generation resumes automatically` };
    const route = geminiRouteFor();
    const via = route ? ` via ${route.model} (${route.version})${route.model !== config.geminiImageModel ? ` — the configured model ${config.geminiImageModel} was refused` : ''}` : '';
    return img
      ? { ok: true, detail: `ok — received ${img.mime}, ${img.buffer.byteLength.toLocaleString()} bytes${via}` }
      : { ok: false, detail: 'no image returned — see function logs ("Gemini image request refused") for the status and message' };
  } catch (err) {
    return { ok: false, detail: String(err).slice(0, 200) };
  }
}

/** Live check that Vercel Blob is connected and writable. For admin diagnostics. */
export async function testBlobWrite(): Promise<{ ok: boolean; detail: string }> {
  if (!blobToken()) {
    return { ok: false, detail: 'No *BLOB_READ_WRITE_TOKEN found — connect a Vercel Blob store to this project and redeploy' };
  }
  try {
    const { url } = await put(`ember/diag-${crypto.randomBytes(6).toString('hex')}.txt`, 'ok', {
      access: 'public',
      contentType: 'text/plain',
      token: blobToken(),
    });
    return { ok: true, detail: `wrote ${url}` };
  } catch (err) {
    const msg = String(err);
    const hint = /private|access/i.test(msg)
      ? ' — this looks like a PRIVATE Blob store; create a PUBLIC one (access mode cannot be changed after creation) and reconnect'
      : '';
    return { ok: false, detail: msg.slice(0, 200) + hint };
  }
}

// ─── Step-image feedback & revisions ─────────────────────────────────────────

/** The current revision + accumulated correction for a step image's base key. */
export async function getImageRevision(baseKey: string): Promise<{ rev: number; correction: string | null }> {
  await ensureTable();
  const row = await queryOne<{ rev: number; correction: string | null }>(
    `SELECT rev, correction FROM image_revisions WHERE base_key = $1`,
    [baseKey],
  );
  return { rev: row?.rev ?? 0, correction: row?.correction ?? null };
}

/** Persist the new revision number + correction for a step image. */
export async function bumpImageRevision(baseKey: string, rev: number, correction: string | null): Promise<void> {
  await ensureTable();
  await query(
    `INSERT INTO image_revisions (base_key, rev, correction, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (base_key) DO UPDATE SET rev = EXCLUDED.rev, correction = EXCLUDED.correction, updated_at = now()`,
    [baseKey, rev, correction],
  );
}

/** Record a piece of user feedback (👍 or 👎 with issue tags / note). */
export async function recordImageFeedback(p: {
  baseKey: string;
  recipeId: string;
  stepIndex: number;
  userId: string;
  vote: 1 | -1;
  tags?: string[];
  note?: string | null;
}): Promise<void> {
  await ensureTable();
  await query(
    `INSERT INTO image_feedback (base_key, recipe_id, step_index, user_id, vote, tags, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [p.baseKey, p.recipeId, p.stepIndex, p.userId, p.vote, p.tags ?? [], p.note ?? null],
  );
}

/**
 * Turn issue tags + a free-text note into a corrective instruction, merged with
 * any prior correction so fixes accumulate across successive regenerations.
 */
export function buildCorrection(tags: string[], note?: string | null, prior?: string | null): string {
  const fixes = tags
    .map((t) => STEP_IMAGE_ISSUES.find((i) => i.key === t)?.fix)
    .filter((f): f is string => !!f);
  if (note && note.trim()) fixes.push(note.trim().slice(0, 300));
  return [prior, ...fixes].filter(Boolean).join('; ').slice(0, 700);
}

// An issue must be reported this many times (site-wide) before its fix is folded
// into EVERY step generation; we apply at most this many of the top issues.
const GLOBAL_MIN_COUNT = parseInt(process.env.STEP_GLOBAL_MIN_COUNT ?? '4', 10);
const GLOBAL_MAX_ISSUES = 2;
const GLOBAL_TTL_MS = 5 * 60 * 1000;
let globalCorrCache: { at: number; value: { text: string; sig: string; tags: string[] } } | null = null;

/**
 * The site-wide corrective guidance derived from recurring 👎 feedback: the fix
 * phrases for the most-reported issues that cross the threshold. `sig` is a
 * stable signature folded into step cache keys, so when the dominant issue
 * changes, step images regenerate once with the new fix. Cached in-process (5m).
 */
export async function getGlobalStepCorrection(): Promise<{ text: string; sig: string; tags: string[] }> {
  const now = Date.now();
  if (globalCorrCache && now - globalCorrCache.at < GLOBAL_TTL_MS) return globalCorrCache.value;

  let value = { text: '', sig: '', tags: [] as string[] };
  try {
    await ensureTable();
    const rows = await query<{ tag: string; n: number }>(
      `SELECT unnest(tags) AS tag, count(*)::int AS n FROM image_feedback
       WHERE vote = -1 GROUP BY 1 HAVING count(*) >= $1 ORDER BY n DESC, tag ASC LIMIT $2`,
      [GLOBAL_MIN_COUNT, GLOBAL_MAX_ISSUES],
    );
    const tags = rows.map((r) => r.tag);
    const fixes = tags.map((t) => STEP_IMAGE_ISSUES.find((i) => i.key === t)?.fix).filter((f): f is string => !!f);
    if (fixes.length) {
      value = {
        text: `Recurring quality rules from user feedback (always obey): ${fixes.join('; ')}.`,
        sig: [...tags].sort().join('-').replace(/[^a-z0-9-]/gi, '').slice(0, 40),
        tags,
      };
    }
  } catch {
    /* image_feedback not created yet */
  }
  globalCorrCache = { at: now, value };
  return value;
}

/** Return the cached image for `cacheKey` (with who made it) without generating anything. */
export async function peekCachedImage(cacheKey: string): Promise<ImageEntry | null> {
  try {
    await ensureTable();
    return await getCached(cacheKey);
  } catch {
    return null;
  }
}

/** True when `entry` is missing, or is a stand-in Gemini could now replace. */
export const needsGeneration = (entry: ImageEntry | null): boolean => !entry || isUpgradable(entry);

/**
 * Resolve a durable text-to-image entry for `cacheKey` (recipe hero): cache hit →
 * Gemini → server-side Pollinations → null.
 *
 * `upgrade` re-makes a cached non-Gemini image when Gemini is available — used
 * on the signed-in recipe page so heroes made by the fallback improve as
 * they're viewed, without regenerating the whole catalogue at once.
 */
export async function resolveGeneratedImage(
  cacheKey: string,
  prompt: string,
  size: Size = DEFAULT_SIZE,
  opts: { aspectRatio?: string; upgrade?: boolean; check?: CheckSpec } = {},
): Promise<(ImageEntry & { generations?: number }) | null> {
  try {
    await ensureTable();
    const hit = await getCached(cacheKey);
    const upgrading = !!opts.upgrade && isUpgradable(hit);
    if (hit && !upgrading) return hit;

    if (!(await acquireLease(cacheKey, 75))) {
      return await awaitOther(cacheKey, (e) => !upgrading || e.provider === 'gemini');
    }
    try {
      if (config.geminiEnabled) {
        const made = await generateChecked(prompt, { aspectRatio: opts.aspectRatio }, opts.check, { retryWithinMs: 18_000, strict: false });
        if (made.img) {
          const entry = await uploadAndCache(cacheKey, made.img, 'gemini', { replace: upgrading, maxWidth: WIDTH.hero, thumb: true });
          return { ...entry, generations: made.generations };
        }
        if (hit) {
          pauseUpgrades(); // the upgrade didn't work out — keep what we had
          return hit;
        }
      }
      const fallback = await generateFromPollinations(prompt, size, hashId(cacheKey));
      if (!fallback) return null;
      return await uploadAndCache(cacheKey, fallback, 'pollinations', { maxWidth: WIDTH.hero });
    } finally {
      await releaseLease(cacheKey);
    }
  } catch (err) {
    logger.warn({ err: String(err), cacheKey }, 'resolveGeneratedImage failed');
    return null;
  }
}

// v2: the set no longer has cookware on the range (it leaked into every photo).
const KITCHEN_SET_KEY = 'kitchen-set:v2';

/**
 * The one reference photo every step image is matched to: the guide's kitchen,
 * empty, before any food arrives. Made once for the whole site (Gemini only),
 * so every recipe's series shares a countertop, range, cookware and light.
 */
export async function resolveKitchenSet(): Promise<string | null> {
  if (!config.geminiEnabled) return null;
  try {
    await ensureTable();
    const hit = await getCached(KITCHEN_SET_KEY);
    if (hit) return hit.url;
    if (!(await acquireLease(KITCHEN_SET_KEY, 75))) return (await awaitOther(KITCHEN_SET_KEY, () => true))?.url ?? null;
    try {
      const img = await generateWithGemini(KITCHEN_SET_PROMPT, { aspectRatio: '3:2' });
      // Stored small: it is only ever sent back to the model as a reference.
      return img ? (await uploadAndCache(KITCHEN_SET_KEY, img, 'gemini', { maxWidth: WIDTH.reference })).url : null;
    } finally {
      await releaseLease(KITCHEN_SET_KEY);
    }
  } catch (err) {
    logger.warn({ err: String(err) }, 'resolveKitchenSet failed');
    return null;
  }
}

/**
 * Resolve one step photo.
 *
 * With Gemini: photographed against the shared kitchen-set reference (plus the
 * recipe's own hero for plating shots, and the previous attempt when the cook
 * asked for a correction), then checked against `check.brief` by a vision
 * model, with one corrected retry. A photo that can't be made — or can't be
 * made right — is not returned and nothing is cached, so the guide shows a
 * retry instead of a picture that teaches the wrong thing.
 *
 * Without a Gemini key the keyless Pollinations generator is all there is; its
 * images are cached as 'pollinations' and replaced once Gemini is configured.
 */
export async function resolveStepImage(params: {
  cacheKey: string;
  stepPrompt: string;
  /** Key of the recipe's hero image — attached to the plating shot when Gemini made it. */
  heroCacheKey?: string;
  plated?: boolean;
  /** Earlier attempt to correct (feedback-driven regeneration). */
  previousUrl?: string | null;
  /** Generate even if this key is already cached (a new revision). */
  force?: boolean;
  /** What the photo must show, for the vision check. */
  check?: CheckSpec;
}): Promise<{ entry: ImageEntry | null; generations: number; rejected?: string[] }> {
  try {
    await ensureTable();
    const hit = await getCached(params.cacheKey);
    if (hit && !params.force && !isUpgradable(hit)) return { entry: hit, generations: 0 };

    if (!(await acquireLease(params.cacheKey, 75))) {
      return { entry: await awaitOther(params.cacheKey, (e) => !isUpgradable(e)), generations: 0 };
    }
    try {
      if (!config.geminiEnabled) {
        const img = await generateFromPollinations(params.stepPrompt, { width: 768, height: 512 }, hashId(params.cacheKey));
        const entry = img ? await uploadAndCache(params.cacheKey, img, 'pollinations', { replace: !!hit, maxWidth: WIDTH.step }) : hit;
        return { entry, generations: 0 };
      }

      const kinds: ('set' | 'dish' | 'previous')[] = [];
      const references: InlineImage[] = [];
      const attach = async (kind: 'set' | 'dish' | 'previous', url: string | null | undefined): Promise<void> => {
        const inline = url ? await fetchAsInline(url) : null;
        if (inline) {
          kinds.push(kind);
          references.push(inline);
        }
      };
      // Cached only: the set is made by the guide's own preparation call, never
      // inside a step request (which has just enough time for its own photo).
      await attach('set', (await getCached(KITCHEN_SET_KEY))?.url);
      if (params.plated && params.heroCacheKey) {
        const hero = await getCached(params.heroCacheKey);
        if (hero?.provider === 'gemini') await attach('dish', hero.url);
      }
      await attach('previous', params.previousUrl);

      const made = await generateChecked(
        params.stepPrompt + referenceLegend(kinds),
        { references, aspectRatio: '3:2', model: config.geminiStepImageModel },
        params.check,
        { retryWithinMs: 26_000, strict: true },
      );
      if (!made.img) {
        if (hit && !made.issues) pauseUpgrades();
        return { entry: hit && hit.provider === 'gemini' ? hit : null, generations: made.generations, rejected: made.issues };
      }
      const entry = await uploadAndCache(params.cacheKey, made.img, 'gemini', { replace: !!hit, maxWidth: WIDTH.step });
      return { entry, generations: made.generations };
    } finally {
      await releaseLease(params.cacheKey);
    }
  } catch (err) {
    logger.warn({ err: String(err), cacheKey: params.cacheKey }, 'resolveStepImage failed');
    return { entry: null, generations: 0 };
  }
}
