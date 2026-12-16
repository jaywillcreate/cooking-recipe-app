import { z } from 'zod';
import { route, requireUser, readBody, json, badRequest, notFound, clientIp } from '@/lib/server/http';
import { queryOne } from '@/lib/server/db';
import { serializeRecipeForUser } from '@/lib/server/services/recipes';
import { assertRateLimit } from '@/lib/server/services/rateLimit';
import { sendEmail, renderRecipeEmail, emailConfigured, type EmailableRecipe } from '@/lib/server/services/email';
import { config } from '@/lib/server/config';
import { assertMaySendEmail } from '@/lib/server/services/emailVerification';
import { getPublicSlug, shareUrl } from '@/lib/server/services/sharing';
import { logger } from '@/lib/server/logger';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const schema = z.object({
  to: z.string().min(3).max(400), // comma/space/semicolon-separated recipients
  note: z.string().max(500).optional().default(''),
});

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_RECIPIENTS = 5;

export const POST = route(async (req: NextRequest, ctx: { params: { id: string } }) => {
  const u = requireUser(req);
  const recipeId = z.string().uuid().safeParse(ctx.params.id);
  if (!recipeId.success) throw notFound('Recipe not found');

  // Only accounts with a confirmed address may send mail to other people.
  await assertMaySendEmail(u.id);

  const { to, note } = await readBody(req, schema);
  const recipients = Array.from(
    new Set(to.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)),
  );
  if (recipients.length === 0) throw badRequest('Enter at least one email address.');
  if (recipients.length > MAX_RECIPIENTS) throw badRequest(`You can email up to ${MAX_RECIPIENTS} people at once.`);
  const invalid = recipients.filter((e) => !EMAIL_RE.test(e));
  if (invalid.length) throw badRequest(`Not a valid email: ${invalid[0]}`);

  // Cap outbound email so this can't be used as a spam relay — counted per
  // recipient (not per request), per account and per source address.
  await assertRateLimit(`email:${u.id}`, 20, 86400, 'Daily email limit reached. Try again tomorrow.', recipients.length);
  await assertRateLimit(`email:ip:${clientIp(req)}`, 60, 86400, 'Daily email limit reached. Try again tomorrow.', recipients.length);

  const r = await serializeRecipeForUser(u.id, recipeId.data);
  if (!r) throw notFound('Recipe not found');

  const sender = await queryOne<{ name: string; email: string }>(
    `SELECT p.name, u.email FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1`,
    [u.id],
  );

  const recipe: EmailableRecipe = {
    title: String(r.title),
    cuisine: String(r.cuisine),
    time: String(r.time),
    desc: String(r.desc),
    ingredients: (r.ingredients as string[]) ?? [],
    steps: (r.steps as string[]) ?? [],
    image: (r.photo as string | null) ?? placeholderImage(String(r.title), String(r.cuisine), recipeId.data),
  };
  // /recipe/<id> only opens for the owner. Link recipients to the public page
  // when the recipe has one; otherwise to the site (the email carries the full recipe).
  const slug = await getPublicSlug(recipeId.data).catch(() => null);
  const viewUrl = slug ? shareUrl(slug) : config.publicOrigin;
  const mail = renderRecipeEmail(recipe, sender?.name ?? '', note, viewUrl);

  let sent = 0;
  let lastError = '';
  for (const addr of recipients) {
    try {
      await sendEmail({ to: addr, ...mail, replyTo: sender?.email });
      sent++;
    } catch (err) {
      lastError = (err as Error).message;
      logger.error({ err: lastError, addr }, 'Recipe email send failed');
    }
  }
  if (sent === 0) {
    // Surface the real provider error to admins to make setup debuggable.
    const detail = u.role === 'admin' && lastError ? ` [${lastError}]` : '';
    throw badRequest(`Could not send the email right now — try again in a moment.${detail}`);
  }

  return json({ sent, recipients: recipients.length, delivered: emailConfigured() });
});

/** Same generated dish photo the UI uses, computed server-side for the email. */
function placeholderImage(title: string, cuisine: string, id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  const prompt = encodeURIComponent(`appetizing professional food photography of ${title}, ${cuisine} cuisine, plated on a dish, natural soft light, top-down, high detail`);
  return `https://image.pollinations.ai/prompt/${prompt}?width=600&height=400&nologo=true&seed=${h % 100000}`;
}
