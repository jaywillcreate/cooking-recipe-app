import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { config } from '../config';
import { logger } from '../logger';
import { query } from '../db';
import { extractJson } from './ai';
import { checkPrompt } from '@/lib/stepShots';

/**
 * Checks a generated photo against its brief with a vision model before it is
 * stored or shown — the backstop against image-model hallucinations (a third
 * fillet, a frying pan in a "preheat the oven" step, a different dish on the
 * final plate). A failed check returns the problems as fix instructions so the
 * photo can be regenerated with exactly those corrections.
 *
 * The checker never blocks images because it is itself unavailable: a timeout
 * or unreadable answer passes the photo (and is logged).
 */

export interface CheckSpec {
  kind: 'step' | 'hero';
  brief: string;
  userId?: string | null;
}
export interface CheckResult {
  pass: boolean;
  issues: string[];
  /** True when no check actually ran (disabled, unsupported format, checker error). */
  skipped?: boolean;
}

const CHECK_TIMEOUT_MS = 20_000;
const SUPPORTED = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
type Supported = (typeof SUPPORTED)[number];

const verdictSchema = z.object({
  pass: z.boolean(),
  issues: z.array(z.string()).default([]),
});

/**
 * Log an auxiliary model call (guide planning, photo checks) to ai_usage. Not
 * counted against the user's creation quota. 'guide' is accepted once
 * db/schema.sql has been applied; until then the CHECK constraint rejects it,
 * so the row is filed under 'variant' (also uncounted).
 */
export async function recordAuxUsage(
  userId: string | null | undefined,
  model: string,
  inTok: number,
  outTok: number,
  success: boolean,
  error: string | null,
): Promise<void> {
  const insert = (kind: string) =>
    query(
      `INSERT INTO ai_usage (user_id, kind, model, input_tokens, output_tokens, success, error) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId ?? null, kind, model, inTok, outTok, success, error],
    );
  await insert('guide')
    .catch(() => insert('variant'))
    .catch((err) => logger.warn({ err: String(err) }, 'Failed to write ai_usage row'));
}

export async function checkImage(img: { buffer: Buffer; mime: string }, spec: CheckSpec): Promise<CheckResult> {
  if (!config.imageCheckEnabled) return { pass: true, issues: [], skipped: true };
  if (!(SUPPORTED as readonly string[]).includes(img.mime)) return { pass: true, issues: [], skipped: true };
  const model = config.imageCheckModel;
  let inTok = 0;
  let outTok = 0;
  try {
    const client = new Anthropic({ apiKey: config.anthropicApiKey, maxRetries: 0, timeout: CHECK_TIMEOUT_MS });
    const msg = await client.messages.create({
      model,
      max_tokens: 400,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: img.mime as Supported, data: img.buffer.toString('base64') } },
            { type: 'text', text: checkPrompt(spec.kind, spec.brief) },
          ],
        },
      ],
    });
    inTok = msg.usage.input_tokens;
    outTok = msg.usage.output_tokens;
    const text = msg.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('');
    const verdict = verdictSchema.parse(extractJson(text));
    const issues = verdict.issues.map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean).slice(0, 4);
    await recordAuxUsage(spec.userId, model, inTok, outTok, true, null);
    if (verdict.pass) return { pass: true, issues: [] };
    return { pass: false, issues: issues.length ? issues : ['match the brief exactly'] };
  } catch (err) {
    await recordAuxUsage(spec.userId, model, inTok, outTok, false, String(err).slice(0, 300));
    logger.warn({ err: String(err), kind: spec.kind }, 'Photo check unavailable — passing the image unchecked');
    return { pass: true, issues: [], skipped: true };
  }
}
