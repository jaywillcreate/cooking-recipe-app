/**
 * The visual guide's photo direction.
 *
 * A step photo is only useful if it shows what the cook should be looking at
 * right now: the right food, in the right state, in the right pan, on or off
 * the heat. Keyword-matching the step text can't know that the sweet potatoes
 * are still raw in step 1 or that the fish in step 8 is a portioned fillet, so
 * the guide is planned first: a language model reads the whole recipe and
 * writes one "shot" per step (lib/server/services/visualGuide.ts), and the
 * image model then photographs each shot from the brief built here.
 *
 * Pure module — no server imports — so the prompt builder is unit-testable.
 */

export interface StepShot {
  /** The single frozen moment, described as the camera would see it. */
  moment: string;
  /** What the food is in or on: "12-inch cast-iron skillet", "end-grain cutting board", "dinner plate". */
  vessel: string;
  /** Whether the vessel is actively being heated in this moment. */
  heat: 'none' | 'stovetop' | 'oven' | 'grill';
  camera: 'overhead' | 'three-quarter' | 'close-up';
  hands: 'none' | 'one' | 'two';
  /** The utensil in use, or '' when there is none. */
  tool: string;
  /** Every food in frame, each with its state ("raw orange sweet potato in 1-inch cubes"). */
  visible: string[];
  /** True when the finished dish is being assembled, garnished or served. */
  plated: boolean;
}

/**
 * One kitchen for every photo in every guide, so a series reads as a single
 * shoot. Written out (rather than left to a reference image alone) because the
 * text is what holds when no reference is available.
 */
export const KITCHEN_SET =
  'a real, lived-in home kitchen: a pale honed-marble countertop, a matte-black gas range with cast-iron grates, a softly out-of-focus white tile backsplash, seasoned black cast-iron and brushed stainless-steel cookware, plain wooden and stainless utensils, small white ceramic prep bowls and an end-grain maple cutting board';

const PREP_LIGHT =
  'Bright, soft, diffused daylight from a large window at the left, gentle shadows falling to the right, neutral white balance; high clarity with the action tack-sharp and a moderately shallow depth of field (50mm lens look); matte surfaces, so steel and wet ingredients show texture rather than glare.';

const PLATED_LIGHT =
  'Soft, diffused window light from the side and slightly behind the plate, with gentle shadows and subtle negative fill on the opposite side for a three-dimensional look; a matte, non-reflective ceramic plate on a weathered-wood board set on the same counter; minimal props, one authentic finishing detail (a deliberate garnish or a small drip of sauce), background clean and slightly out of focus (85mm lens look).';

const CAMERA: Record<StepShot['camera'], string> = {
  overhead: 'shot from directly overhead (a 90-degree top-down view)',
  'three-quarter': 'shot from a 45-degree angle, slightly above and beside the work, the way the cook sees it',
  'close-up': 'a tight close-up that fills the frame with the action',
};

const clean = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

function heatLine(shot: StepShot): string {
  const v = clean(shot.vessel, 80) || 'the pan';
  switch (shot.heat) {
    case 'stovetop':
      return `The ${v} sits squarely on a lit burner of the gas range, a low blue flame just visible beneath it.`;
    case 'oven':
      return `The ${v} is on the middle rack of an open, lit home oven.`;
    case 'grill':
      return `The food is on the hot grates of a grill, with real char where it touches the bars.`;
    default:
      return `The ${v} rests flat on the countertop; nothing in the frame is on the heat.`;
  }
}

function handsLine(shot: StepShot): string {
  const tool = clean(shot.tool, 60);
  if (shot.hands === 'none') {
    return 'The food and cookware are the entire subject: the cook has stepped out of frame.';
  }
  const grip = tool ? ` holding ${/^(a|an|the)\b/i.test(tool) ? tool : `a ${tool}`} in a natural, practised grip` : '';
  if (shot.hands === 'two') {
    return `Both hands of one cook — a left and a right, five fingers each — are at work${grip}, entering from the bottom edge of the frame; the frame ends at the forearms, so the rest of the cook stays out of view.`;
  }
  return `A single adult hand and forearm enters from the edge of the frame${grip}; the frame ends at the forearm, so the rest of the cook stays out of view.`;
}

/**
 * The image-model prompt for one planned shot. Written as a described scene
 * rather than a keyword list, and phrased positively (what IS in frame) so the
 * model isn't primed with the very things we want left out.
 */
export function shotPrompt(shot: StepShot): string {
  const visible = shot.visible.map((v) => clean(v, 120)).filter(Boolean).slice(0, 6);
  return [
    `A single photorealistic photograph from a step-by-step cookbook, ${CAMERA[shot.camera]}.`,
    `The moment: ${clean(shot.moment, 420)}`,
    visible.length
      ? `In frame: ${visible.join('; ')}. These are the only foods on the counter — everything else in the recipe is still put away.`
      : '',
    heatLine(shot),
    handsLine(shot),
    `The setting is ${KITCHEN_SET}.`,
    shot.plated ? PLATED_LIGHT : PREP_LIGHT,
    'Every food looks exactly as it would at this stage — raw things raw, seared things seared, portions at true-to-life size — and every object rests on a surface or in a hand. One continuous, uncropped photograph with clean edges, free of any lettering.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The reference image that fixes the series' environment: the empty set, before any food arrives. */
export const KITCHEN_SET_PROMPT =
  `A photorealistic wide photograph of an empty cooking workstation, shot from a 45-degree angle: ${KITCHEN_SET}. ` +
  'The cutting board sits on the counter beside the range with a seasoned cast-iron skillet on a front burner (unlit), a stainless saucepan behind it, and a few empty prep bowls and a wooden spoon to one side. ' +
  PREP_LIGHT +
  ' The counter is clean and clear of food; the kitchen is quiet and unoccupied. One continuous photograph, free of any lettering.';

/** Text appended to a step prompt to say what each attached reference image is for. */
export function referenceLegend(refs: ('set' | 'dish' | 'previous')[]): string {
  if (!refs.length) return '';
  const ord = ['first', 'second', 'third'];
  const lines = refs.map((r, i) => {
    const n = ord[i] ?? `${i + 1}th`;
    if (r === 'set') {
      return `The ${n} reference image is the kitchen this whole series is photographed in: keep its countertop, range, backsplash, cookware finish, light direction and colour grade exactly, but frame a new shot for this step rather than repeating its composition.`;
    }
    if (r === 'dish') {
      return `The ${n} reference image is this recipe's finished dish: the plated food here is that same dish, with the same components and colours.`;
    }
    return `The ${n} reference image is an earlier attempt at this exact photo: keep everything that was right about it and change only what the corrections ask for.`;
  });
  return `\n\n${lines.join(' ')}`;
}
