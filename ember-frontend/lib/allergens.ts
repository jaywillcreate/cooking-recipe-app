/**
 * A deterministic backstop for the "allergies are absolute" promise.
 *
 * Recipe generation tells the model to avoid a cook's allergens, but a prompt
 * is a request, not a guarantee. Every generated ingredient list is therefore
 * scanned here before it is stored or shown; a hit fails the generation.
 *
 * The lists favour precision: each rule names foods that plainly contain the
 * allergen, and strips look-alikes that don't ("coconut milk", "peanut butter"
 * for a dairy allergy, "oyster mushrooms" for shellfish) before matching. It
 * catches obvious slips — it is not a substitute for reading a label.
 *
 * Pure module (no server-only imports) so it can be unit-tested directly.
 */

interface Rule {
  /** Words that mean the allergen is present. */
  terms: RegExp;
  /** Phrases to remove first because they only look like the allergen. */
  safe?: RegExp;
}

const PLANT = '(?:coconut|oat|almond|soy|soya|rice|cashew|hemp|pea|macadamia|hazelnut|plant[- ]based|non[- ]dairy|dairy[- ]free|vegan)';

const RULES: Record<string, Rule> = {
  peanuts: {
    terms: /\b(?:peanuts?|groundnuts?|satay)\b/g,
    safe: /\bpeanut[- ]free\b/g,
  },
  'tree nuts': {
    terms: /\b(?:almonds?|walnuts?|pecans?|cashews?|pistachios?|hazelnuts?|macadamias?|brazil nuts?|pine nuts?|chestnuts?|pralines?|marzipan|frangipane|gianduja|nutella)\b/g,
    safe: /\b(?:water chestnuts?|nut[- ]free)\b/g,
  },
  milk: {
    terms: /\b(?:milk|butter|buttermilk|cream|cheese|yogurt|yoghurt|ghee|whey|casein|paneer|ricotta|mozzarella|parmesan|parmigiano|pecorino|feta|cheddar|mascarpone|custard|half[- ]and[- ]half|cr[eè]me fra[iî]che|kefir|labneh|queso|halloumi|gruy[eè]re|brie|gouda|burrata|cotija|provolone|gorgonzola)\b/g,
    safe: new RegExp(
      `\\b${PLANT}\\s+(?:milk|butter|cream|cheese|yogurt|yoghurt|creamer)\\b` +
        '|\\b(?:peanut|almond|cashew|sunflower(?: seed)?|seed|nut|apple|cocoa|cacao|shea) butter\\b' +
        '|\\bbutter (?:lettuce|beans?)\\b|\\bcream of (?:tartar|coconut)\\b|\\bcreamed coconut\\b' +
        '|\\b(?:dairy|milk|lactose)[- ]free\\b',
      'g',
    ),
  },
  eggs: {
    terms: /\b(?:eggs?|mayonnaise|mayo|meringue|aioli)\b/g,
    safe: /\b(?:egg[- ]free|eggless|vegan (?:mayonnaise|mayo|aioli)|(?:flax|chia) eggs?)\b/g,
  },
  fish: {
    terms: /\b(?:fish|salmon|tuna|cod|snapper|halibut|tilapia|trout|anchov(?:y|ies)|sardines?|mackerel|bass|mahi|swordfish|haddock|pollock|catfish|bonito|dashi|worcestershire)\b/g,
    safe: /\b(?:fish[- ]free|vegan fish sauce|(?:kombu|shiitake) dashi)\b/g,
  },
  shellfish: {
    terms: /\b(?:shellfish|shrimps?|prawns?|crabs?|crabmeat|lobsters?|crawfish|crayfish|scallops?|clams?|mussels?|oysters?|squid|calamari|octopus|langoustines?)\b/g,
    safe: /\b(?:shellfish[- ]free|oyster mushrooms?|(?:vegetarian|vegan|mushroom) oyster sauce)\b/g,
  },
  soy: {
    terms: /\b(?:soy|soya|soybeans?|tofu|tempeh|edamame|miso|tamari|natto|shoyu|doenjang|gochujang)\b/g,
    safe: /\b(?:soy[- ]free|coconut aminos)\b/g,
  },
  gluten: {
    terms: /\b(?:wheat|flour|bread|breadcrumbs?|panko|pasta|spaghetti|linguine|fettuccine|penne|noodles?|couscous|bulgur|barley|rye|seitan|farro|semolina|spelt|pita|naan|baguette|brioche|crackers?|soy sauce|beer|orzo|udon|ramen)\b/g,
    safe: new RegExp(
      '\\b(?:rice|almond|coconut|chickpea|corn|tapioca|buckwheat|oat|cassava|potato|sorghum|millet|quinoa|gram|besan|masa|glass|zucchini|kelp|shirataki|mung bean|sweet potato)' +
        '\\s+(?:starch |vermicelli )?(?:flour|noodles?|pasta|bread|crackers?)\\b',
      'g',
    ),
  },
  sesame: {
    terms: /\b(?:sesame|tahini|gomasio|furikake)\b/g,
    safe: /\bsesame[- ]free\b/g,
  },
};

/** What a cook might type or pick, mapped onto the rules above. */
const ALIASES: [RegExp, string[]][] = [
  [/\bpeanuts?\b|\bgroundnuts?\b/, ['peanuts']],
  [/\btree[- ]?nuts?\b/, ['tree nuts']],
  [/^(?:all )?nuts?$/, ['peanuts', 'tree nuts']],
  [/\bmilk\b|\bdairy\b|\blactose\b/, ['milk']],
  [/\beggs?\b/, ['eggs']],
  [/\bshellfish\b|\bcrustaceans?\b|\bmollus[ck]s?\b/, ['shellfish']],
  [/^(?:fin ?)?fish$|^seafood$/, ['fish']],
  [/^seafood$/, ['shellfish']],
  [/\bsoy\b|\bsoya\b/, ['soy']],
  [/\bgluten\b|\bwheat\b|\bcoeliac\b|\bceliac\b/, ['gluten']],
  [/\bsesame\b/, ['sesame']],
];

const DIET_RULES: Record<string, string[]> = {
  'gluten-free': ['gluten'],
  'dairy-free': ['milk'],
};

/** Words that show up in free-text allergy notes but aren't foods. */
const NOT_A_FOOD = new Set([
  'none', 'nothing', 'no', 'n/a', 'na', 'nil', 'allergy', 'allergies', 'allergic', 'intolerance', 'intolerant',
  'mild', 'severe', 'slight', 'sensitivity', 'sensitive', 'free', 'and', 'or', 'the', 'any', 'all', 'known',
]);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A custom allergen typed by the cook ("strawberries") → a whole-word matcher that tolerates plurals. */
function customMatcher(term: string): RegExp | null {
  const t = term.trim().toLowerCase();
  if (t.length < 3 || t.length > 30 || NOT_A_FOOD.has(t) || !/^[a-z][a-z' -]*$/.test(t)) return null;
  let stem = escapeRe(t);
  if (/ies$/.test(t)) stem = `${escapeRe(t.slice(0, -3))}(?:y|ies)`;
  else if (/[^aeiou]y$/.test(t)) stem = `${escapeRe(t.slice(0, -1))}(?:y|ies)`;
  else if (/[^s]s$/.test(t)) stem = `${escapeRe(t.slice(0, -1))}s?`;
  else stem = `${stem}(?:e?s)?`;
  return new RegExp(`\\b${stem}\\b`);
}

export interface AllergenViolation {
  ingredient: string;
  allergen: string;
}

/**
 * Check ingredient lines against a cook's allergens.
 * @param allergies free text and/or selected chips, comma-separated ("Peanuts, Milk, kiwi")
 * @param diets     selected diets — only the exclusion diets ("Gluten-free", "Dairy-free") are enforced here
 */
export function findAllergenViolations(ingredients: string[], allergies: string, diets: string[] = []): AllergenViolation[] {
  const ruleNames = new Set<string>();
  const custom: { name: string; re: RegExp }[] = [];

  for (const raw of allergies.split(/[,;\n/]|\band\b/i)) {
    const term = raw.trim().toLowerCase().replace(/^no\s+/, '').replace(/\s+allerg(?:y|ies)$/, '');
    if (!term) continue;
    const hits = ALIASES.filter(([re]) => re.test(term)).flatMap(([, names]) => names);
    if (hits.length) hits.forEach((h) => ruleNames.add(h));
    else {
      const re = customMatcher(term);
      if (re) custom.push({ name: term, re });
    }
  }
  for (const d of diets) (DIET_RULES[d.trim().toLowerCase()] ?? []).forEach((r) => ruleNames.add(r));
  if (!ruleNames.size && !custom.length) return [];

  const out: AllergenViolation[] = [];
  for (const ingredient of ingredients) {
    const line = ingredient.toLowerCase();
    for (const name of ruleNames) {
      const rule = RULES[name];
      if (!rule) continue;
      // An ingredient explicitly sold as gluten-free is taken at its word.
      if (name === 'gluten' && /\bgluten[- ]free\b|\bgf\b/.test(line)) continue;
      const cleaned = rule.safe ? line.replace(rule.safe, ' ') : line;
      rule.terms.lastIndex = 0;
      if (rule.terms.test(cleaned)) out.push({ ingredient, allergen: name });
    }
    for (const c of custom) if (c.re.test(line)) out.push({ ingredient, allergen: c.name });
  }
  return out;
}
