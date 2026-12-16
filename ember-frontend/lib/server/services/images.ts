import 'server-only';
import crypto from 'node:crypto';
import { put, del } from '@vercel/blob';
import { query, queryOne } from '../db';
import { config } from '../config';
import { logger } from '../logger';
import { hitRateLimit } from './rateLimit';
import { pollinationsUrl, hashId, STEP_IMAGE_ISSUES } from '@/lib/tokens';
import { KITCHEN_SET_PROMPT, referenceLegend } from '@/lib/stepShots';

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

async function generateWithGemini(prompt: string, opts: GeminiOpts = {}): Promise<Generated | null> {
  const key = config.geminiApiKey;
  if (!key) return null;

  const parts: unknown[] = [];
  for (const ref of opts.references ?? []) parts.push({ inlineData: { mimeType: ref.mime, data: ref.data } });
  parts.push({ text: prompt });

  // Attempt 1: richest request (explicit IMAGE modality, a wide 4:3 frame at the
  // configured resolution, and a low thinking level to keep latency down).
  // Attempt 2: the bare request, which every image model accepts. We fall back
  // if the model rejects the config OR returns no image part — so a model or
  // API-version quirk can never silently disable Gemini.
  const model = opts.model ?? config.geminiImageModel;
  const started = Date.now();
  const first = await callGemini(key, model, parts, {
    responseModalities: ['IMAGE'],
    imageConfig: { aspectRatio: opts.aspectRatio ?? '4:3', imageSize: config.geminiImageSize },
    thinkingConfig: { thinkingLevel: config.geminiThinkingLevel },
  });
  if (first !== 'retry') return first;
  // Only worth a second call when the first was refused quickly (a config the
  // model doesn't accept). After a slow miss there's no time left in the
  // request to try again.
  if (Date.now() - started > 12_000) return null;
  const second = await callGemini(key, model, parts, undefined);
  return second === 'retry' ? null : second;
}

type GeminiResult = Generated | null | 'retry';

async function callGemini(key: string, model: string, parts: unknown[], generationConfig?: Record<string, unknown>): Promise<GeminiResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEMINI_TIMEOUT_MS);
  try {
    const body: Record<string, unknown> = { contents: [{ parts }] };
    if (generationConfig) body.generationConfig = generationConfig;
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      },
    );
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // A 400 while sending the optional config → retry the bare request instead.
      if (res.status === 400 && generationConfig) return 'retry';
      logger.warn({ status: res.status, body: text }, 'Gemini image request failed');
      return null;
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: GeminiPart[] } }[] };
    for (const part of data.candidates?.[0]?.content?.parts ?? []) {
      if (part.thought) continue;
      const inline = part.inlineData ?? part.inline_data;
      const b64 = inline?.data;
      if (b64) {
        const mime = (part.inlineData?.mimeType ?? part.inline_data?.mime_type ?? 'image/png').toLowerCase();
        return { buffer: Buffer.from(b64, 'base64'), mime: EXT[mime] ? mime : 'image/png' };
      }
    }
    // 200 but no image part — retry the bare request once before giving up.
    if (generationConfig) return 'retry';
    logger.warn('Gemini image response contained no image part');
    return null;
  } catch (err) {
    logger.warn({ err: String(err) }, 'Gemini image generation errored');
    return null;
  } finally {
    clearTimeout(timer);
  }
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
    return img
      ? { ok: true, detail: `ok — received ${img.mime}, ${img.buffer.byteLength.toLocaleString()} bytes` }
      : { ok: false, detail: 'no image returned — see function logs for the Gemini error/status' };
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
  opts: { aspectRatio?: string; upgrade?: boolean } = {},
): Promise<ImageEntry | null> {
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
        const img = await generateWithGemini(prompt, { aspectRatio: opts.aspectRatio });
        if (img) return await uploadAndCache(cacheKey, img, 'gemini', { replace: upgrading, maxWidth: WIDTH.hero, thumb: true });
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

const KITCHEN_SET_KEY = 'kitchen-set:v1';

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
 * recipe's own hero for the plating shot, and the previous attempt when the
 * cook asked for a correction). If Gemini can't produce it, nothing is
 * returned and nothing is cached — a wrong picture teaches the wrong thing, so
 * the guide shows a retry instead of a stand-in.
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
}): Promise<ImageEntry | null> {
  try {
    await ensureTable();
    const hit = await getCached(params.cacheKey);
    if (hit && !params.force && !isUpgradable(hit)) return hit;

    if (!(await acquireLease(params.cacheKey, 75))) {
      return await awaitOther(params.cacheKey, (e) => !isUpgradable(e));
    }
    try {
      if (!config.geminiEnabled) {
        const img = await generateFromPollinations(params.stepPrompt, { width: 768, height: 512 }, hashId(params.cacheKey));
        return img ? await uploadAndCache(params.cacheKey, img, 'pollinations', { replace: !!hit, maxWidth: WIDTH.step }) : hit;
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

      const img = await generateWithGemini(params.stepPrompt + referenceLegend(kinds), {
        references,
        aspectRatio: '3:2',
        model: config.geminiStepImageModel,
      });
      if (!img) {
        if (hit) pauseUpgrades();
        return hit && hit.provider === 'gemini' ? hit : null;
      }
      return await uploadAndCache(params.cacheKey, img, 'gemini', { replace: !!hit, maxWidth: WIDTH.step });
    } finally {
      await releaseLease(params.cacheKey);
    }
  } catch (err) {
    logger.warn({ err: String(err), cacheKey: params.cacheKey }, 'resolveStepImage failed');
    return null;
  }
}
