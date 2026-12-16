/**
 * The visual guide's photo direction.
 *
 * A step photo is only useful if it shows what the cook should be looking at
 * right now: the right food, in the right state and quantity, in the right
 * pan, on or off the heat. Keyword-matching the step text can't know that the
 * sweet potatoes are still raw in step 1 or that there are two fillets, not
 * three, so the guide is planned first (lib/server/services/visualGuide.ts):
 * a language model fixes the facts every photo must agree on (servings,
 * equipment, how each food looks raw and done, the finished plate) and then
 * writes one "shot" per step. The image model photographs each shot from the
 * brief built here, and a vision model checks the result against the same
 * brief before anyone sees it (lib/server/services/imageCheck.ts).
 *
 * Pure module — no server imports — so every prompt here is unit-testable.
 */

export interface StepShot {
  /** The single frozen moment, described as the camera would see it. */
  moment: string;
  /** What the food is in or on, exactly as the plan's equipment list describes it. */
  vessel: string;
  /** Whether the vessel is actively being heated in this moment. */
  heat: 'none' | 'stovetop' | 'oven' | 'grill';
  camera: 'overhead' | 'three-quarter' | 'close-up';
  hands: 'none' | 'one' | 'two';
  /** The utensil in use, or '' when there is none. */
  tool: string;
  /** Every food in frame, each with its exact quantity and state ("2 raw skinless corvina fillets, patted dry"). */
  visible: string[];
  /** True when the finished dish is being assembled, garnished or served. */
  plated: boolean;
  /** For plated shots: the finished dish exactly as the recipe plates it (filled in from the plan). */
  dish?: string;
}

/**
 * One kitchen for every photo in every guide, so a series reads as a single
 * shoot. Cookware is deliberately absent: each shot names its own vessel, and
 * a set full of pans invites the model to put them in every picture.
 */
export const KITCHEN_SET =
  'a real, lived-in home kitchen: a pale honed-marble countertop, a matte-black gas range with cast-iron grates, a softly out-of-focus white tile backsplash, plain wooden and stainless utensils, small white ceramic prep bowls and an end-grain maple cutting board';

const PREP_LIGHT =
  'Bright, soft, diffused daylight from a large window at the left, gentle shadows falling to the right, neutral white balance; high clarity with the food and the action tack-sharp and a moderately shallow depth of field (50mm lens look); matte surfaces, so steel and wet ingredients show texture rather than glare. The frame is tidy and uncluttered, like a professional cookbook\'s step photo.';

const PLATED_LIGHT =
  'Soft, diffused window light from the side and slightly behind the plate, with gentle shadows and subtle negative fill on the opposite side for a three-dimensional look; matte, non-reflective ceramic on a weathered-wood board set on the same marble counter; minimal props; the food plated to restaurant standard — clean rims, deliberate height and placement, sauce applied with intent, garnish fresh and sparing; background clean and slightly out of focus (85mm lens look).';

const CAMERA: Record<StepShot['camera'], string> = {
  overhead: 'shot from directly overhead (a 90-degree top-down view), close enough that the bowl, board or plate fills most of the frame',
  'three-quarter':
    'shot from a 45-degree angle, slightly above and beside the work, the way the cook sees it — close enough that the vessel fills about two-thirds of the frame, with the burner or counter edge just in view',
  'close-up': 'a tight close-up that fills the frame with the food and the action, the background softly blurred',
};

const clean = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

function heatLine(shot: StepShot): string {
  const v = clean(shot.vessel, 140) || 'the pan';
  switch (shot.heat) {
    case 'stovetop':
      return `The ${v} sits squarely on one lit burner of the gas range, a low blue flame just visible beneath it; the other burners are off and bare.`;
    case 'oven':
      return `The ${v} is on the middle rack of an open, lit home oven.`;
    case 'grill':
      return 'The food is on the hot grates of a grill, with real char where it touches the bars.';
    default:
      return `The ${v} rests flat on the countertop; nothing in the frame is on the heat, and the range behind is off and bare.`;
  }
}

function handsLine(shot: StepShot): string {
  const tool = clean(shot.tool, 60);
  if (shot.hands === 'none') {
    return 'The food and cookware are the entire subject: the cook has stepped out of frame.';
  }
  const grip = tool ? ` holding ${/^(a|an|the)\b/i.test(tool) ? tool : `a ${tool}`} in a natural, practised grip` : '';
  if (shot.hands === 'two') {
    return `Both hands of one cook — a left and a right, five fingers each — are at work${grip}, entering from the bottom edge of the frame; the frame stops at mid-forearm, so the cook is present only as a pair of hands.`;
  }
  return `A single adult hand and forearm enters from the edge of the frame${grip}; the frame stops at mid-forearm, so the cook is present only as that hand.`;
}

/**
 * The image-model prompt for one planned shot. Written as a described scene
 * rather than a keyword list, and phrased positively (what IS in frame) so the
 * model isn't primed with the very things we want left out.
 */
export function shotPrompt(shot: StepShot): string {
  const visible = shot.visible.map((v) => clean(v, 160)).filter(Boolean).slice(0, 6);
  const dish = shot.plated ? clean(shot.dish ?? '', 500) : '';
  return [
    `A single photorealistic photograph from a professional step-by-step cookbook, ${CAMERA[shot.camera]}.`,
    `The moment: ${clean(shot.moment, 420)}`,
    visible.length
      ? `In frame, in exactly these quantities: ${visible.join('; ')}. These are the only foods on the counter — everything else in the recipe is still put away.`
      : '',
    dish ? `The finished plate, exactly as the recipe serves it: ${dish}` : '',
    heatLine(shot),
    handsLine(shot),
    `The setting is ${KITCHEN_SET}.`,
    shot.plated ? PLATED_LIGHT : PREP_LIGHT,
    'Every food looks exactly as it would at this stage — raw things raw, seared things seared, portions at true-to-life size and in exactly the numbers stated — and every object rests on a surface or in a hand. One continuous, uncropped photograph with clean edges, free of any lettering.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The same shot as a plain checklist — what the photo checker verifies. */
export function shotBrief(shot: StepShot): string {
  const visible = shot.visible.map((v) => clean(v, 160)).filter(Boolean).slice(0, 6);
  return [
    `Moment: ${clean(shot.moment, 420)}`,
    `Vessel: ${clean(shot.vessel, 140) || 'not specified'} — ${shot.heat === 'none' ? 'off the heat' : `on the ${shot.heat === 'stovetop' ? 'lit stovetop' : shot.heat}`}`,
    `Hands: ${shot.hands === 'none' ? 'none' : shot.hands === 'one' ? 'one hand' : 'two hands (one cook)'}${shot.tool ? `, using ${clean(shot.tool, 60)}` : ''}`,
    visible.length ? `Foods in frame, exact quantities: ${visible.join('; ')}` : '',
    shot.plated && shot.dish ? `Finished plate: ${clean(shot.dish, 500)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The checker's brief for a recipe's hero photo. */
export function heroBrief(title: string, cuisine: string, description?: string | null): string {
  const desc = clean(description ?? '', 300);
  return [
    `The finished dish "${clean(title, 160)}" (${cuisine}), plated and photographed at the table, with no people or hands in frame.`,
    desc ? `What should be on the plate: ${desc}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Instructions for the vision model that checks a generated photo against
 * its brief. It fails a photo only for errors a cook would be misled or put
 * off by — never for taste — and returns each problem as a fix instruction,
 * so a failed photo can be regenerated with exactly those corrections.
 */
export function checkPrompt(kind: 'step' | 'hero', brief: string): string {
  const rules =
    kind === 'hero'
      ? [
          'Not one single continuous photograph (a collage, split panel or inset), or any lettering, logo or watermark.',
          'Any person, face, hand or arm in the frame.',
          'Not recognisably the dish in the brief: a main component missing, or a prominent food the brief does not describe.',
          'Physically wrong: floating or merged objects, food fused into the plate, impossible shapes.',
        ]
      : [
          'Not one single continuous photograph (a collage, split panel, inset or before/after), or any lettering, logo or watermark.',
          'People: a face, head, shoulder or torso in frame; more hands than the brief allows; a hand that is malformed, has the wrong number of fingers, or is not attached to an arm; a grip that could not hold the tool.',
          'Quantities: a food in the brief shown in a clearly different number (three fillets when the brief says two; one plate when it says two).',
          'Equipment: a clearly different vessel or appliance than the brief names (a bowl for a skillet, a glass dish for a tube pan, a whisk where the brief says a mixer); or a pan on a lit burner when the brief says off the heat, or off the burner when it says on.',
          'Food state: a food in the wrong state for the brief (raw where it should be seared, finished sauce during prep), or a prominent food the brief does not include.',
          'Technique or safety: a hand inside a hot pan, a knife edge toward the steadying hand, raw fish or meat touching ready-to-eat food, floating or merged objects.',
        ];
  return (
    `You are a strict photo editor for a professional cookbook, checking an AI-generated ${kind === 'hero' ? 'dish photo' : 'step-by-step photo'} against its brief before it is published.\n\n` +
    `BRIEF\n${brief}\n\n` +
    'Fail the photo ONLY for these problems:\n' +
    rules.map((r, i) => `${i + 1}. ${r}`).join('\n') +
    '\n\nIgnore background fixtures and props, garnish placement, lighting and colour taste, and anything the brief does not specify. When in doubt about a small detail, pass.\n' +
    'Respond with ONLY valid JSON, no markdown: {"pass":true|false,"issues":["each problem as a short instruction for the photographer, e.g. \\"show exactly two fillets\\""]}'
  );
}

/** The reference image that fixes the series' environment: the empty set, before any food arrives. */
export const KITCHEN_SET_PROMPT =
  `A photorealistic wide photograph of an empty cooking workstation, shot from a 45-degree angle: ${KITCHEN_SET}. ` +
  'The gas range is off and its grates are bare; the cutting board sits on the counter beside it with a few empty prep bowls and a wooden spoon to one side. ' +
  PREP_LIGHT +
  ' The counter is clean and clear of food; the kitchen is quiet and unoccupied. One continuous photograph, free of any lettering.';

/** Text appended to a step prompt to say what each attached reference image is for. */
export function referenceLegend(refs: ('set' | 'dish' | 'previous')[]): string {
  if (!refs.length) return '';
  const ord = ['first', 'second', 'third'];
  const lines = refs.map((r, i) => {
    const n = ord[i] ?? `${i + 1}th`;
    if (r === 'set') {
      return `The ${n} reference image is the kitchen this whole series is photographed in: keep its countertop, range, backsplash, light direction and colour grade exactly, but frame a new shot for this step rather than repeating its composition. The cookware in this photo is only the cookware described above.`;
    }
    if (r === 'dish') {
      return `The ${n} reference image is this recipe's finished dish: the plated food here is that same dish — same plate, components, colours and garnish — arranged as described above.`;
    }
    return `The ${n} reference image is an earlier attempt at this exact photo: keep everything that was right about it and change only what the corrections ask for.`;
  });
  return `\n\n${lines.join(' ')}`;
}
