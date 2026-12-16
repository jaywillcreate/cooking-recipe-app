import type { CSSProperties } from 'react';

/** Ember design tokens — single source of truth (from the handoff spec). */
export const C = {
  bg: '#faf5ec',
  surface: '#ffffff',
  ink: '#241a12',
  dark: '#241a12',
  rust: '#c4552d',
  rustHover: '#a8461f',
  gold: '#e8a13c',
  green: '#2f7a4d',
  goldText: '#9a6a10',
  muted: 'rgba(36,26,18,0.6)',
  muted55: 'rgba(36,26,18,0.55)',
  muted65: 'rgba(36,26,18,0.65)',
  muted75: 'rgba(36,26,18,0.75)',
  line: 'rgba(36,26,18,0.12)',
  line15: 'rgba(36,26,18,0.15)',
  line22: 'rgba(36,26,18,0.22)',
  error: '#a33',
} as const;

/** Cuisine → accent colour (card top border + cuisine label). */
export const ACCENTS: Record<string, string> = {
  Italian: '#c4552d',
  Japanese: '#9a6a10',
  Thai: '#2f7a4d',
  Mexican: '#b0451f',
  Indian: '#a8621a',
  Korean: '#8c3b2e',
  Mediterranean: '#2f7a4d',
  French: '#7a5a2f',
  American: '#8c3b2e',
  Chinese: '#b0392b',
  Vietnamese: '#2f7a4d',
  Spanish: '#c76a1e',
  Greek: '#2f6f8c',
  'Middle Eastern': '#a8621a',
  Turkish: '#8c3b2e',
  Moroccan: '#b0451f',
  Caribbean: '#1e8a6b',
  'Cajun & Creole': '#a8461f',
  Southern: '#8c5a2f',
  Brazilian: '#2f8a3d',
  Peruvian: '#b0392b',
  Filipino: '#9a6a10',
  Ethiopian: '#8c3b2e',
  German: '#5a6b3a',
  British: '#7a5a2f',
  Persian: '#2f6f8c',
  Baking: '#9a6a10',
};
export const accentFor = (cuisine: string): string => ACCENTS[cuisine] ?? C.rust;

// Popular/broad cuisines first (Discover's quick-filter row uses the first 7),
// then regional depth, with Baking last (it opens a dedicated options section).
export const CUISINES = [
  'Italian', 'Mexican', 'Chinese', 'Japanese', 'Indian', 'Thai', 'French',
  'Mediterranean', 'Korean', 'Vietnamese', 'Spanish', 'Greek', 'American',
  'Middle Eastern', 'Turkish', 'Moroccan', 'Caribbean', 'Cajun & Creole',
  'Southern', 'Brazilian', 'Peruvian', 'Filipino', 'Ethiopian', 'German',
  'British', 'Persian', 'Baking',
];

/** Baking-specific options, shown when the user picks the "Baking" cuisine. */
export const BAKE_TYPES = ['Bread', 'Cake', 'Cookies', 'Pastry', 'Pie & Tart', 'Muffins & Quick bread', 'Cupcakes', 'Brownies & Bars', 'Scones & Biscuits', 'Doughnuts'];
export const BAKE_FLAVORS = ['Any', 'Chocolate', 'Fruit', 'Vanilla & classic', 'Citrus', 'Nutty', 'Spiced', 'Savory'];
export const DIETS = ['None', 'Vegetarian', 'Vegan', 'Pescatarian', 'Gluten-free', 'Dairy-free', 'Low-carb'];
export const SKILLS = ['Beginner', 'Comfortable', 'Adventurous'];
export const TIMES = ['15 min', '30 min', '45 min', '1 hr+'];
export const GOALS = ['Balanced', 'High protein', 'Low calorie', 'Heart healthy', 'No goal'];
export const ALLERGENS = ['Peanuts', 'Tree nuts', 'Milk', 'Eggs', 'Fish', 'Shellfish', 'Soy', 'Gluten', 'Sesame'];

/** Recipes are written for a base of 4 servings; scale ingredient quantities. */
export const BASE_SERVINGS = 4;

const UNICODE_FRACTIONS: Record<string, number> = {
  '½': 0.5, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 0.25, '¾': 0.75, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875,
};

export function formatQty(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  const whole = Math.floor(rounded);
  const frac = rounded - whole;
  const near = (v: number) => Math.abs(frac - v) < 0.06;
  let fracStr = '';
  if (near(0.5)) fracStr = '½';
  else if (near(1 / 3)) fracStr = '⅓';
  else if (near(2 / 3)) fracStr = '⅔';
  else if (near(0.25)) fracStr = '¼';
  else if (near(0.75)) fracStr = '¾';
  else if (frac > 0.06) return String(rounded);
  if (whole === 0 && fracStr) return fracStr;
  return fracStr ? `${whole}${fracStr}` : String(whole);
}

/**
 * Scale the leading quantity in an ingredient line by a factor. Handles
 * integers, decimals, "1 1/2", and unicode fractions (½). Non-quantified lines
 * are returned unchanged.
 */
export function scaleIngredient(line: string, factor: number): string {
  if (factor === 1) return line;
  // "1 1/2 cups" or "1/2 cup"
  const asciiMixed = line.match(/^(\d+)\s+(\d+)\/(\d+)\s*(.*)$/);
  if (asciiMixed) {
    const val = (parseInt(asciiMixed[1]!) + parseInt(asciiMixed[2]!) / parseInt(asciiMixed[3]!)) * factor;
    return `${formatQty(val)} ${asciiMixed[4]}`.trim();
  }
  const asciiFrac = line.match(/^(\d+)\/(\d+)\s*(.*)$/);
  if (asciiFrac) {
    const val = (parseInt(asciiFrac[1]!) / parseInt(asciiFrac[2]!)) * factor;
    return `${formatQty(val)} ${asciiFrac[3]}`.trim();
  }
  const uni = line.match(/^(\d*)\s*([½⅓⅔¼¾⅛⅜⅝⅞])\s*(.*)$/);
  if (uni) {
    const val = ((uni[1] ? parseInt(uni[1]) : 0) + (UNICODE_FRACTIONS[uni[2]!] ?? 0)) * factor;
    return `${formatQty(val)} ${uni[3]}`.trim();
  }
  const dec = line.match(/^(\d+(?:\.\d+)?)\s*(.*)$/);
  if (dec) {
    const val = parseFloat(dec[1]!) * factor;
    return `${formatQty(val)} ${dec[2]}`.trim();
  }
  return line;
}

export const mono = "'IBM Plex Mono', monospace";

/** Chip style (ported from the prototype's chip() helper). */
export function chipStyle(active: boolean, activeBg: string, small = false): CSSProperties {
  return {
    fontSize: small ? 12 : 12.5,
    fontWeight: 700,
    fontFamily: 'inherit',
    cursor: 'pointer',
    padding: small ? '7px 13px' : '8px 16px',
    borderRadius: 999,
    border: active ? '1.5px solid transparent' : `1.5px solid ${C.line22}`,
    background: active ? activeBg : 'transparent',
    color: active ? '#fff' : C.muted75,
    lineHeight: 1,
  };
}

/** Nav pill style. */
export function navStyle(active: boolean): CSSProperties {
  return {
    fontFamily: 'inherit',
    fontSize: 13.5,
    fontWeight: 700,
    cursor: 'pointer',
    border: 'none',
    padding: '9px 18px',
    borderRadius: 999,
    background: active ? C.gold : 'transparent',
    color: active ? C.ink : 'rgba(36,26,18,0.65)',
  };
}

/** Repeating-stripe placeholder background (matches prototype thumbBg). */
export const stripeBg =
  'repeating-linear-gradient(45deg,#efe7d8,#efe7d8 10px,#e9dfcc 10px,#e9dfcc 20px)';

export function thumbBackground(photo: string | null | undefined): string {
  return photo ? `#e9dfcc url("${photo}") center/cover no-repeat` : stripeBg;
}

export const todayLabel = (): string =>
  new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// ─── Recipe imagery ─────────────────────────────────────────────────────────
interface ImageableRecipe {
  id: string;
  title: string;
  cuisine: string;
  tags?: string[];
  photo?: string | null;
}

/** Stable numeric hash of an id → deterministic image seed. */
export function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 100000;
}

/** Keyless Pollinations image URL (fallback when Gemini isn't configured). */
export function pollinationsUrl(prompt: string, width: number, height: number, seed: number): string {
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true&seed=${seed}`;
}

/**
 * Professional food-photography direction (foodgawker / editorial cookbook
 * style). Two looks keep a recipe's hero and its step series coherent:
 * PLATED_STYLE for finished dishes, PREP_STYLE for in-progress technique shots.
 * REALISM guards against the common AI food-image defects (bad hands, mixed
 * raw/cooked textures, floating objects).
 */
const REALISM =
  'photorealistic, one continuous photograph (a single frame, never a collage or split panel); if the cook appears at all it is only as hands and forearms entering from the edge of the frame, with a natural grip and five fingers per hand — the rest of the cook stays out of view; cooked and raw textures accurate and consistent for this exact stage of cooking (never mix raw and finished looks); portions at true-to-life size; every object resting on a surface or held in a hand; free of any lettering, labels or watermarks';

const PLATED_STYLE =
  'editorial food photography: soft, diffused natural side-lighting from a large window with gentle shadows and subtle negative fill for a three-dimensional look; a non-reflective matte ceramic plate on a neutral matte surface (dark slate, weathered wood or concrete); minimal rustic props; one authentic finishing detail (an intentional garnish, a light sauce drip or a few crumbs); clean, slightly out-of-focus background; the food plated to culinary-industry standards';

const PREP_STYLE =
  "instructional cookbook photography: bright, soft, diffused natural side-lighting with high clarity and crisp detail and no harsh glare on tools or wet ingredients; a neutral, clean, non-reflective matte surface (marble, light wood or concrete); the recipe's raw, whole ingredients arranged tidily in the background to show the components; an uncluttered, instructional frame focused on the hands executing the technique";

// Bump a version to invalidate cached images after a prompt change. Steps are
// versioned separately so improving them doesn't force every hero to be remade.
export const HERO_CACHE_VERSION = 'v3';
export const STEP_CACHE_VERSION = 'v5';

/** Build the image-generation prompt for a specific recipe's finished dish. */
export function recipeImagePrompt(title: string, cuisine: string, description?: string | null): string {
  // The name alone leaves the model guessing what is on the plate; the
  // recipe's own one-line description says which components to show.
  const desc = (description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return (
    `Appetizing hero photo, from a 45-degree diner's perspective, of the finished dish "${title}" (${cuisine} cuisine), plated for one and garnished.` +
    (desc ? ` What is on the plate: ${desc} Every component named there is clearly visible and identifiable.` : '') +
    ` The plate is the entire subject — the table is set and the diner has not yet sat down. ${PLATED_STYLE}. ${REALISM}.`
  );
}

/**
 * Infer, from a step's wording, what the photo must physically show: which
 * vessel is in use, whether it sits on a lit stove, and which utensil/action is
 * involved. This grounds the generated image in real cooking so pans are on the
 * heat, ingredients land in the right container, and utensils match the task.
 */
export function analyzeStep(text: string): { scene: string; angle: string; motion: string; plated: boolean } {
  // Asides explain why, they don't describe the action: "patting dry ensures a
  // crisp, not steamed, crust" is not a step on the stove, and "mash off-heat
  // … residual heat keeps it loose" is the opposite of one. Drop them, and the
  // negated-heat phrases, before reading the step for its technique.
  const action = text
    .toLowerCase()
    .replace(/\s[—–-]\s.*$/, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(off[- ]heat|off the heat|remove(d)? from (the )?heat|residual heat|carryover( cooking)?|keep(s|ing)? warm|until (just )?warm|room temperature|not steamed|preheat(ed)?)\b/g, ' ');
  // A leading label ("Season fish:", "Mise en place:", "Plate:") names the step.
  const lead = /^\s*([a-z][a-z' -]{2,28}):/.exec(action)?.[1] ?? '';
  const s = ` ${action} `;
  const has = (...ws: string[]) => ws.some((w) => s.includes(w));
  const leads = (...ws: string[]) => ws.some((w) => lead.includes(w));

  // Explicit vessel wins; otherwise infer from the action below.
  let vessel =
    has('skillet') ? 'a skillet' :
    has('wok') ? 'a wok' :
    has('saucepan') ? 'a saucepan' :
    has('dutch oven') ? 'a Dutch oven' :
    has('stockpot', ' pot') ? 'a pot' :
    has('frying pan', 'fry pan', 'nonstick', ' pan') ? 'a frying pan' :
    has('sheet pan', 'baking sheet', 'tray') ? 'a baking sheet' :
    has('casserole', 'baking dish', 'ovenproof') ? 'a baking dish' :
    has('blender', 'food processor') ? 'a blender' :
    has(' bowl') ? 'a mixing bowl' :
    '';

  // Steps whose label says they happen away from the heat stay there, whatever
  // cooking words appear later in the sentence.
  const prepLabel = leads('mise en place', 'prep', 'season', 'marinat', 'rest', 'plate', 'serve', 'garnish', 'assemble', 'pickle', 'dress', 'build', 'make the');
  const resting = leads('rest') || /^\s*(rest|let (it|them|the [a-z]+) (rest|sit|stand)|set (it |them )?aside)\b/.test(action);
  const away = prepLabel || resting;
  const inPan = has('skillet', 'frying pan', 'fry pan', ' pan');
  const onHeat = !away && has('sear', 'saut', 'fry', 'brown', 'boil', 'simmer', 'sizzl', 'melt', 'reduce', 'deglaze', 'poach', 'steam', 'caramel', 'scramble', 'stir-fry', 'stir fry', 'blanch', 'blister', 'render', 'heat ', 'cook', 'toast', 'sweat', 'crisp', 'char');
  const oven = !away && has('bake', 'roast', 'broil');
  // "Char in a dry skillet" is stovetop work; only a real grill gets grill marks.
  const grill = !away && (has('grill pan') ? false : has('barbecue') || (has('grill', 'char') && !inPan));
  const cut = leads('mise en place', 'prep') || has('chop', 'dice', 'slice', 'mince', 'julienne', 'peel', 'grate', 'shred', 'cut ', 'trim', 'cube');
  const mix = has('whisk', 'mix', 'combine', 'beat', 'fold', 'stir together', 'toss', 'marinat', 'coat', 'season', 'rub', 'mash', 'knead', 'dress', 'whip', 'blend', 'batter');
  const add = has('add', 'pour', 'drop', 'sprinkle', 'stir in', 'incorporat', 'transfer', 'fold in', 'arrange', 'layer', 'top with', 'spoon');
  const plate = !resting && (leads('plate', 'serve', 'garnish', 'assemble') || has('serve', 'plated', 'garnish', 'drizzle', 'top with', 'among bowls', 'among plates', 'between bowls', 'between plates', 'onto plates', 'onto a plate', 'onto each plate', 'to plates', 'to bowls'));

  if (!vessel) {
    if (oven) vessel = 'a baking dish';
    else if (grill) vessel = 'a grill';
    else if (onHeat) vessel = 'a frying pan';
    else if (mix) vessel = 'a mixing bowl';
    else if (cut) vessel = 'a wooden cutting board';
    else if (plate) vessel = 'a serving plate';
    else vessel = 'the appropriate container';
  }

  // Cooking/heat dominates the scene when present (e.g. "add the diced onions
  // and sauté" is a stovetop step, not a cutting step — "diced" just describes
  // the onion). Pure prep actions fall through to the board/bowl. The camera
  // angle + frozen-motion follow food-photography convention for each action.
  let scene: string;
  let angle = 'sharp 45-degree over-the-shoulder';
  let motion = '';
  let plated = false;

  if (resting) {
    scene = 'the cooked food resting undisturbed on a plate or board on the counter, away from the heat';
    angle = '45-degree';
    motion = '';
  } else if (leads('plate', 'serve', 'garnish', 'assemble') || /^\s*(garnish|serve|plate|divide)\b/.test(action)) {
    scene = 'the finished dish being portioned and garnished on serving plates or bowls';
    angle = '45-degree diner\'s';
    motion = 'a final garnish being placed by hand';
    plated = true;
  } else if (oven) {
    scene = `${vessel} of food going into or resting inside a home oven`;
    angle = '45-degree';
    motion = 'golden colour just beginning to develop';
  } else if (grill) {
    scene = 'food searing on a hot grill with clear grill marks';
    motion = 'a little smoke and char rising from the grates';
  } else if (onHeat) {
    scene = `${vessel} sitting ON a lit stovetop burner over visible heat, a hand guiding the food with a spatula or tongs`;
    motion = 'gentle steam or a light sizzle rising from the pan';
  } else if (mix) {
    scene = `ingredients being combined in ${vessel} using the right tool (whisk, spatula or spoon)`;
    angle = 'top-down overhead';
    motion = has('pour') ? 'a smooth stream pouring in' : 'the mixture caught in motion';
  } else if (cut) {
    const CUTS: [string, string][] = [['chop', 'chopped'], ['dic', 'diced'], ['slic', 'sliced'], ['minc', 'minced'], ['peel', 'peeled'], ['grat', 'grated'], ['shred', 'shredded'], ['trim', 'trimmed'], ['cub', 'cubed']];
    const how = CUTS.find(([stem]) => s.includes(` ${stem}`))?.[1] ?? 'cut';
    scene = `ingredients being ${how} on a wooden cutting board — one hand steadying the food, the other holding a sharp chef's knife in a safe grip`;
    angle = 'macro close-up';
    motion = 'clean, even knife cuts';
  } else if (plate) {
    scene = 'the finished dish being portioned and garnished on serving plates or bowls';
    angle = '45-degree diner\'s';
    motion = 'a final garnish being placed by hand';
    plated = true;
  } else {
    scene = `the ingredients resting in ${vessel}`;
  }

  if (add && !cut && !plate && !oven && !resting) {
    scene += `; the ingredient this step names shown mid-motion clearly being added INTO ${vessel}`;
    motion = motion || 'the ingredient caught mid-pour or mid-drop as it enters the vessel';
  }

  return { scene, angle, motion, plated };
}

/**
 * Feedback taxonomy for a step image. `label` is shown to the user; `fix` is the
 * corrective instruction folded into the regeneration prompt so the model
 * addresses exactly what was wrong. Shared by the client UI and the server.
 */
export const STEP_IMAGE_ISSUES: { key: string; label: string; fix: string }[] = [
  { key: 'not-on-stove', label: 'Not on the stove', fix: 'the pan or pot MUST sit on a lit stovetop burner over visible heat, never floating or on a bare counter' },
  { key: 'wrong-tool', label: 'Wrong pan/utensil', fix: 'use the correct cookware and utensil for this exact action' },
  { key: 'ingredients-missing', label: 'Ingredients not added', fix: 'clearly show the ingredients this step names being added INTO the correct pan, pot or bowl' },
  { key: 'unrealistic', label: 'Looks unreal', fix: 'remove any distorted, floating, duplicated or invented objects; keep hands, fingers and food proportions natural and realistic' },
  { key: 'mismatch', label: "Doesn't match step", fix: 'the image must depict exactly what the written step describes and nothing else' },
];

/** Build the image-generation prompt illustrating a single method step. */
export function stepImagePrompt(cuisine: string, stepText: string, _title?: string): string {
  const clean = stepText.replace(/\s+/g, ' ').slice(0, 420);
  // Deliberately NOT naming the dish: the title drags the finished plate (its
  // sauce, its garnish) into every step, including the ones where the fish is
  // still raw. The step text says what is in play.
  const dish = ` from a ${cuisine} recipe`;
  const a = analyzeStep(clean);
  return [
    `Photorealistic ${a.angle} instructional cooking photo showing exactly this one step${dish}: "${clean}". Show only the foods this step itself mentions, in the state they would be in at this point and in exactly the numbers the step gives (two fillets means two).`,
    `Show: ${a.scene}.`,
    a.motion ? `Capture an authentic mid-action moment: ${a.motion}.` : '',
    `Cooking realism (must obey): a pan or pot that is actively cooking sits directly on a lit stovetop burner; food that is being prepped, seasoned, rested or plated is on the counter, away from the heat; ingredients being added are clearly going INTO the correct pan, pot or bowl (not beside it); the cooking technique shown must be culinarily correct for this step; include only the ingredients and utensils this exact step needs; utensils must match the task (knife for cutting, whisk/spoon for mixing, tongs or spatula at the pan).`,
    `${a.plated ? PLATED_STYLE : PREP_STYLE}. ${REALISM}.`,
  ].filter(Boolean).join(' ');
}

/**
 * The image to show for a recipe: the user's uploaded photo if present,
 * otherwise our same-origin image proxy (/api/img/recipe/:id). The proxy
 * resolves to a cached Vercel Blob image (generated once via Gemini "Nano
 * Banana" or server-side Pollinations) — so the browser never calls an image
 * provider directly and per-IP rate limits can't break a gallery of thumbnails.
 * Usable as an <img src> or a CSS background URL.
 */
export function recipeImageUrl(r: ImageableRecipe): string {
  if (r.photo) return r.photo;
  return `/api/img/recipe/${r.id}`;
}

/** Card-sized version of a recipe's image (≈512px wide) for grids and lists. */
export function recipeThumbUrl(r: ImageableRecipe): string {
  if (r.photo) return r.photo;
  return `/api/img/recipe/${r.id}?s=thumb`;
}

/** Keyless Pollinations instructional image for one method step. */
export function stepImageUrl(recipeId: string, cuisine: string, stepIndex: number, stepText: string, title?: string): string {
  return pollinationsUrl(stepImagePrompt(cuisine, stepText, title), 512, 340, hashId(recipeId + ':' + stepIndex));
}

const CUISINE_EMOJI: Record<string, string> = {
  Italian: '🍝', Japanese: '🍱', Thai: '🍜', Mexican: '🌮', Indian: '🍛',
  Korean: '🍲', Mediterranean: '🥙', French: '🥐', American: '🍔',
  Chinese: '🥡', Vietnamese: '🍜', Spanish: '🥘', Greek: '🫒', 'Middle Eastern': '🧆',
  Turkish: '🥙', Moroccan: '🍲', Caribbean: '🍹', 'Cajun & Creole': '🦐', Southern: '🍗',
  Brazilian: '🍖', Peruvian: '🐟', Filipino: '🍢', Ethiopian: '🫓', German: '🥨',
  British: '🥧', Persian: '🍚', Baking: '🍪',
};
const TAG_EMOJI: Record<string, string> = {
  pasta: '🍝', cookies: '🍪', dessert: '🍰', tacos: '🌮', salad: '🥗', seafood: '🦐',
  bread: '🍞', curry: '🍛', bowls: '🥣', noodles: '🍜', soup: '🍜', pizza: '🍕', cake: '🍰',
};

/** Emoji shown behind a card if the photo fails to load. */
export function foodEmoji(r: ImageableRecipe): string {
  for (const t of r.tags || []) {
    const e = TAG_EMOJI[t.toLowerCase()];
    if (e) return e;
  }
  return CUISINE_EMOJI[r.cuisine] || '🍽️';
}

/** Soft cuisine-tinted gradient used as the image's backdrop / fallback. */
export function gradientFor(cuisine: string): string {
  const a = accentFor(cuisine);
  return `linear-gradient(135deg, ${a}22, ${a}44)`;
}
