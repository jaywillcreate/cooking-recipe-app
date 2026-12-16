import test from 'node:test';
import assert from 'node:assert/strict';
import { shotPrompt, referenceLegend, KITCHEN_SET, type StepShot } from '../lib/stepShots';
import { analyzeStep, stepImagePrompt, recipeImagePrompt } from '../lib/tokens';

const sear: StepShot = {
  moment: 'Four seasoned snapper fillets lie skin-side down in shimmering oil, edges turning opaque, while a fish spatula presses one flat.',
  vessel: '12-inch cast-iron skillet',
  heat: 'stovetop',
  camera: 'three-quarter',
  hands: 'one',
  tool: 'fish spatula',
  visible: ['four raw-topped snapper fillets, skin-side down', 'a thin film of shimmering olive oil'],
  plated: false,
};

test('a planned shot becomes a complete, positive brief', () => {
  const p = shotPrompt(sear);
  assert.match(p, /45-degree/);
  assert.match(p, /skin-side down/);
  assert.match(p, /12-inch cast-iron skillet sits squarely on one lit burner/);
  assert.match(p, /single adult hand and forearm .* holding a fish spatula/);
  assert.ok(p.includes(KITCHEN_SET));
  assert.match(p, /only foods on the counter/);
  // Nothing in a prep shot should invite a person or the finished plate into frame.
  assert.doesNotMatch(p, /\b(face|woman|man|chef|person)\b/i);
});

test('off-heat and hands-free shots say so', () => {
  const p = shotPrompt({ ...sear, heat: 'none', hands: 'none', tool: '', vessel: 'dinner plate', camera: 'overhead', plated: true });
  assert.match(p, /rests flat on the countertop; nothing in the frame is on the heat/);
  assert.match(p, /cook has stepped out of frame/);
  assert.match(p, /overhead/);
  assert.match(p, /negative fill/); // plated lighting
});

test('reference legend names each image in the order attached', () => {
  assert.equal(referenceLegend([]), '');
  const l = referenceLegend(['set', 'dish', 'previous']);
  assert.match(l, /first reference image is the kitchen/);
  assert.match(l, /second reference image is this recipe's finished dish/);
  assert.match(l, /third reference image is an earlier attempt/);
});

// The heuristic is the fallback when no plan exists. These are the steps of a
// real recipe whose photos came out wrong because a cooking word in an aside
// put a prep step on the stove.
const onStove = (t: string) => /ON a lit stovetop burner/.test(analyzeStep(t).scene);

test('heuristic: prep, seasoning, resting and plating steps stay off the heat', () => {
  assert.equal(onStove('Mise en place: cube sweet potatoes, mince garlic, slice onion. Set a large pot of salted water to boil for the potatoes.'), false);
  assert.equal(onStove('Mash drained sweet potatoes off-heat with 2 tbsp olive oil until smooth; cover to keep warm — residual heat keeps it loose.'), false);
  assert.equal(onStove('Season fish: pat fillets dry again, rub both sides with paste and salt — patting dry ensures a crisp, not steamed, crust.'), false);
  assert.equal(onStove('Rest fish on a plate 3 minutes, loosely tented with foil, so juices redistribute before serving.'), false);
  assert.equal(analyzeStep('Rest fish on a plate 3 minutes, loosely tented with foil, so juices redistribute before serving.').plated, false);
  assert.equal(analyzeStep('Plate: spoon warm sweet potato mash onto each plate, top with fish, spoon sauce over.').plated, true);
  assert.equal(analyzeStep('Garnish with remaining cilantro and sliced scallions; serve immediately with extra lime wedges.').plated, true);
});

test('heuristic: real cooking steps are on the stove', () => {
  assert.equal(onStove('Boil sweet potato cubes in the salted water over high heat 12–15 minutes; drain well.'), true);
  assert.equal(onStove('Sear fish skin-side down in 2 tbsp olive oil in a 12-inch skillet over medium-high (oil shimmers, no smoke) 4–5 minutes.'), true);
  assert.equal(onStove('Char corn: rub ears with 1 tsp olive oil, grill or char in a dry 12-inch cast-iron skillet over medium-high 6–8 minutes.'), true);
});

test('step prompts leave the dish name out; the hero prompt describes the plate', () => {
  const step = stepImagePrompt('Peruvian', 'Boil sweet potato cubes in salted water.', 'Seared Peruvian Snapper with Ají Amarillo-Lime Sauce');
  assert.doesNotMatch(step, /Snapper|Ají/);
  const hero = recipeImagePrompt('Seared Snapper', 'Peruvian', 'Golden-seared snapper with sweet potato mash and charred corn.');
  assert.match(hero, /What is on the plate: Golden-seared snapper with sweet potato mash and charred corn\./);
});

import { shotBrief, heroBrief, checkPrompt } from '../lib/stepShots';

test('a plated shot carries the finished plate into both the prompt and the brief', () => {
  const plate: StepShot = { ...sear, heat: 'none', hands: 'none', tool: '', vessel: '2 wide matte white plates', camera: 'three-quarter', plated: true,
    visible: ['2 seared corvina fillets', 'ají amarillo cream'], dish: 'Two plates, each with one fillet on a pool of ají cream, charred corn alongside, salsa criolla on top.' };
  assert.match(shotPrompt(plate), /The finished plate, exactly as the recipe serves it: Two plates, each with one fillet/);
  assert.match(shotPrompt(plate), /in exactly these quantities: 2 seared corvina fillets/);
  const b = shotBrief(plate);
  assert.match(b, /Vessel: 2 wide matte white plates — off the heat/);
  assert.match(b, /Foods in frame, exact quantities: 2 seared corvina fillets/);
  assert.match(b, /Finished plate: Two plates/);
  // A prep shot never carries the dish, even if one is set.
  assert.doesNotMatch(shotPrompt({ ...sear, dish: 'x plate' }), /finished plate/i);
});

test('the photo check fails only on listed, concrete problems and asks for JSON', () => {
  const step = checkPrompt('step', shotBrief(sear));
  assert.match(step, /BRIEF\nMoment: Four seasoned snapper fillets/);
  assert.match(step, /Quantities: a food in the brief shown in a clearly different number/);
  assert.match(step, /When in doubt about a small detail, pass\./);
  assert.match(step, /"pass":true\|false/);
  const hero = checkPrompt('hero', heroBrief('Seared Corvina', 'Peruvian', 'Corvina on ají cream with corn.'));
  assert.match(hero, /Any person, face, hand or arm in the frame/);
  assert.match(hero, /What should be on the plate: Corvina on ají cream with corn\./);
});
