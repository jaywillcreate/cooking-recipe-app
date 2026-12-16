import { z } from 'zod';
import { route, requireUser, json } from '@/lib/server/http';
import { query } from '@/lib/server/db';
import { serializeRecipe, type RecipeRow } from '@/lib/server/services/recipes';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export const GET = route(async (req: NextRequest) => {
  const u = requireUser(req);
  const sp = req.nextUrl.searchParams;
  const q = z.string().max(120).optional().parse(sp.get('q') || undefined);
  // Single cuisine or comma-separated list (multi-select filter chips).
  const cuisine = z.string().max(400).optional().parse(sp.get('cuisine') || undefined);
  const scope = z.enum(['discover', 'saved', 'web']).default('discover').parse(sp.get('scope') || 'discover');

  const where: string[] = ['(r.owner_id IS NULL OR r.owner_id = $1)'];
  const params: unknown[] = [u.id];

  if (scope === 'web') {
    where.push(`r.source IS NOT NULL AND EXISTS (SELECT 1 FROM followed_sites fs WHERE fs.user_id = $1 AND fs.domain = r.source)`);
  } else if (scope === 'discover' && !q) {
    where.push(`r.source IS NULL`);
  }
  if (scope === 'saved') where.push(`EXISTS (SELECT 1 FROM saves s WHERE s.user_id = $1 AND s.recipe_id = r.id)`);
  const cuisineList = (cuisine ?? '').split(',').map((c) => c.trim()).filter((c) => c && c !== 'All');
  if (cuisineList.length) {
    params.push(cuisineList);
    where.push(`r.cuisine = ANY($${params.length}::text[])`);
  }
  if (q) {
    params.push(q);
    const p = `$${params.length}`;
    where.push(
      `(to_tsvector('english', r.title || ' ' || r.cuisine || ' ' || array_to_string(r.tags,' ') || ' ' || array_to_string(r.ingredients,' ')) @@ plainto_tsquery('english', ${p})
        OR r.title ILIKE '%' || ${p} || '%')`,
    );
  }

  // The nav badge only needs the number — don't ship 200 full recipes for it.
  if (sp.get('count') === '1') {
    const [row] = await query<{ n: number }>(`SELECT count(*)::int AS n FROM recipes r WHERE ${where.join(' AND ')}`, params);
    return json({ count: row?.n ?? 0 });
  }

  const rows = await query<RecipeRow & { saved: boolean; ctags: string[]; user_photo: string | null }>(
    `SELECT r.*,
            EXISTS (SELECT 1 FROM saves s WHERE s.user_id = $1 AND s.recipe_id = r.id) AS saved,
            COALESCE(array(SELECT tag FROM recipe_tags t WHERE t.user_id = $1 AND t.recipe_id = r.id), '{}') AS ctags,
            (SELECT url FROM recipe_photos rp WHERE rp.user_id = $1 AND rp.recipe_id = r.id) AS user_photo
       FROM recipes r
      WHERE ${where.join(' AND ')}
      ORDER BY r.created_at DESC, r.title ASC
      LIMIT 200`,
    params,
  );
  return json({ recipes: rows.map((r) => serializeRecipe(r, { saved: r.saved, customTags: r.ctags, userPhoto: r.user_photo })) });
});
