import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { route, requireUser, json, notFound } from '@/lib/server/http';
import { query } from '@/lib/server/db';
import { serializeRecipeForUser } from '@/lib/server/services/recipes';
import { getPublicSlug } from '@/lib/server/services/sharing';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export const GET = route(async (req: NextRequest, ctx: { params: { id: string } }) => {
  const u = requireUser(req);
  const id = z.string().uuid().safeParse(ctx.params.id);
  if (!id.success) throw notFound('Recipe not found');
  const recipe = await serializeRecipeForUser(u.id, id.data);
  if (!recipe) throw notFound('Recipe not found');
  return json({ recipe });
});

/** Delete a recipe the caller owns. Saves, tags, photos and plans that point at it go with it. */
export const DELETE = route(async (req: NextRequest, ctx: { params: { id: string } }) => {
  const u = requireUser(req);
  const id = z.string().uuid().safeParse(ctx.params.id);
  if (!id.success) throw notFound('Recipe not found');
  const slug = await getPublicSlug(id.data).catch(() => null);
  const rows = await query(`DELETE FROM recipes WHERE id = $1 AND owner_id = $2 RETURNING id`, [id.data, u.id]);
  if (!rows.length) throw notFound('Recipe not found');
  if (slug) {
    // Drop the cached public page right away so the shared link stops working.
    revalidatePath(`/r/${slug}`);
    revalidatePath('/sitemap.xml');
  }
  return json({ ok: true });
});
