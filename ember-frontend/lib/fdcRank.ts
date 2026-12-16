/**
 * Ranking FoodData Central search results.
 *
 * FDC's own relevance score is not usable for this: searching "olive oil"
 * returns "Oil, corn, peanut, and olive" with exactly the same score as "Oil,
 * olive, extra virgin". Believing that ranking would silently attach the wrong
 * composition to an ingredient — the one failure mode that matters here, since
 * a wrong number wearing a confidence badge is worse than no number.
 *
 * Pure and dependency-free so the ranking can be exercised directly against
 * recorded API responses.
 */

export interface SearchHit {
  fdcId: number;
  description: string;
  dataType: string;
}

const STOPWORDS = new Set(['fresh', 'raw', 'whole', 'large', 'medium', 'small', 'of', 'and', 'the', 'in', 'or']);

export const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));

/**
 * Below this the match isn't trustworthy enough to put numbers behind. Set so
 * that a candidate matching only half the query's words ("pork ... ribs" for
 * "short rib") falls short even when nothing better is available.
 */
export const MIN_SCORE = 0.55;

const matches = (want: string, got: string): boolean => got === want || got.startsWith(want) || want.startsWith(got);

/**
 * Processing words that change what a food *is*, not just how it's described.
 * "Tomato powder" is dehydrated — 302 kcal per 100 g against 18 for the fruit
 * — and "Vinegar, red wine" is not wine at all. Both outscored the real food
 * because a terse description scores well on precision, so a description
 * carrying one of these when the ingredient didn't ask for it is penalised.
 */
const FORM_WORDS =
  /\b(powder|powdered|dehydrated|freeze[- ]dried|dried|vinegar|juice|concentrate|extract|syrup|canned|frozen|sauce|soup|smoked|salted|sweetened|condensed|evaporated|pickled|candied|bouillon|creamed)\b/gi;

/**
 * Words that describe a food's form, cut or colour without naming it. A
 * candidate that shares ONLY these with the ingredient is a different food:
 * "ground cumin" is not "Emu, ground", "ají amarillo paste" is not "Nuts,
 * almond paste", "sesame oil" is not "Oil, olive". They still count towards
 * coverage — "tomato paste" should prefer the paste — but at least one word
 * that actually names the food has to match too.
 */
const DESCRIPTORS = new Set([
  'ground', 'paste', 'powder', 'powdered', 'sauce', 'dried', 'dry', 'chopped', 'sliced', 'diced', 'minced', 'crushed',
  'cooked', 'roasted', 'toasted', 'smoked', 'canned', 'frozen', 'juice', 'oil', 'flour', 'butter', 'cheese', 'stock',
  'broth', 'extract', 'syrup', 'vinegar', 'leaves', 'leaf', 'flakes', 'fillet', 'fillets', 'breast', 'thigh', 'leg',
  'wing', 'loin', 'steak', 'chop', 'sweet', 'hot', 'green', 'red', 'white', 'black', 'yellow', 'baby', 'wild',
  'light', 'dark', 'extra', 'virgin', 'unsalted', 'salted', 'boneless', 'skinless', 'seed', 'seeds',
]);

/** Form words present in the description but absent from what was asked for. */
function formMismatch(term: string, description: string): number {
  const asked = term.toLowerCase();
  const found = new Set((description.toLowerCase().match(FORM_WORDS) ?? []).map((w) => w.trim()));
  let unasked = 0;
  for (const word of found) if (!asked.includes(word)) unasked++;
  return unasked;
}

/**
 * Score a candidate against the search term.
 *
 * Four signals, because coverage alone is not enough — "Oil, corn, peanut, and
 * olive" covers every word of "olive oil" just as well as "Oil, olive, extra
 * virgin" does:
 *
 *   coverage  how much of the query the description accounts for
 *   precision how little unrelated padding it carries
 *   position  where the query's words fall — USDA writes the head noun first,
 *             so "Oil, olive, …" names olive oil while "Oil, corn, peanut, and
 *             olive" only mentions it fourth
 *   dataset   a light preference for the generic, complete datasets
 *
 * Plus three penalties: records joining several foods with "and" are blends,
 * not the ingredient; babyfood/restaurant records are rarely what a recipe
 * means; and a description carrying a processing word the ingredient never
 * asked for is a different food ("Tomato powder" for tomatoes, "Vinegar, red
 * wine" for wine). Drinks are deliberately NOT penalised — wine, stock and
 * juice are ordinary cooking ingredients USDA files under "Beverages, …".
 */
export function rank(term: string, hit: SearchHit): number {
  const want = tokens(term);
  const got = tokens(hit.description);
  if (want.length === 0 || got.length === 0) return 0;

  const hits = want.map((w) => ({ w, i: got.findIndex((g) => matches(w, g)) })).filter((h) => h.i >= 0);
  // When the ingredient has a word that names the food, a candidate has to
  // match one of those — sharing only "ground" or "paste" doesn't count.
  const naming = want.filter((w) => !DESCRIPTORS.has(w));
  if (naming.length > 0 && !hits.some((h) => !DESCRIPTORS.has(h.w))) return 0;
  const found = hits.map((h) => h.i);
  const coverage = found.length / want.length;
  const precision = found.length / got.length;

  // Mean position of the matched words, normalised by description length: 1
  // when they lead the description, falling away as they drift to the back.
  const meanPos = found.length ? found.reduce((a, b) => a + b, 0) / found.length : got.length;
  const position = found.length ? 1 / (1 + meanPos / got.length) : 0;

  const typeBonus = hit.dataType === 'SR Legacy' ? 0.06 : hit.dataType === 'Foundation' ? 0.05 : 0;
  const blend = /\band\b/i.test(hit.description) ? 0.15 : 0;
  // Capped: one wrong form is disqualifying enough, several aren't worse.
  const form = Math.min(formMismatch(term, hit.description), 2) * 0.18;
  const junk = /\b(babyfood|infant formula|restaurant|fast food|candies)\b/i.test(hit.description) ? 0.25 : 0;

  return coverage * 0.55 + precision * 0.2 + position * 0.25 + typeBonus - blend - junk - form;
}

/** Candidates best-first, with their scores. */
export function rankAll(term: string, hits: SearchHit[]): { hit: SearchHit; score: number }[] {
  return hits.map((hit) => ({ hit, score: rank(term, hit) })).sort((a, b) => b.score - a.score);
}
