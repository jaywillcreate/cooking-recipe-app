import test from 'node:test';
import assert from 'node:assert/strict';
import { findAllergenViolations } from '../lib/allergens';

const hit = (ingredients: string[], allergies: string, diets: string[] = []) =>
  findAllergenViolations(ingredients, allergies, diets).map((v) => v.allergen);

test('no allergens selected → nothing flagged', () => {
  assert.deepEqual(hit(['2 cups whole milk', '1 cup peanuts'], ''), []);
  assert.deepEqual(hit(['2 cups whole milk'], 'none'), []);
});

test('chips catch the obvious foods', () => {
  assert.deepEqual(hit(['2 tbsp unsalted butter'], 'Milk'), ['milk']);
  assert.deepEqual(hit(['1/2 cup roasted peanuts, chopped'], 'Peanuts'), ['peanuts']);
  assert.deepEqual(hit(['1 lb large shrimp, peeled'], 'Shellfish'), ['shellfish']);
  assert.deepEqual(hit(['4 (6-oz) skin-on snapper fillets'], 'Fish'), ['fish']);
  assert.deepEqual(hit(['2 large eggs'], 'Eggs'), ['eggs']);
  assert.deepEqual(hit(['3 tbsp soy sauce'], 'Soy'), ['soy']);
  assert.deepEqual(hit(['2 tbsp tahini'], 'Sesame'), ['sesame']);
  assert.deepEqual(hit(['1/4 cup almond flour'], 'Tree nuts'), ['tree nuts']);
  assert.deepEqual(hit(['2 cups all-purpose flour'], 'Gluten'), ['gluten']);
});

test('look-alikes are not flagged', () => {
  assert.deepEqual(hit(['1 can coconut milk', '2 tbsp peanut butter', '1 tsp cream of tartar', '1 butternut squash'], 'Milk'), []);
  assert.deepEqual(hit(['8 oz oyster mushrooms'], 'Shellfish'), []);
  assert.deepEqual(hit(['1 medium eggplant'], 'Eggs'), []);
  assert.deepEqual(hit(['1 can water chestnuts', '1 tsp nutmeg'], 'Tree nuts'), []);
  assert.deepEqual(hit(['8 oz rice noodles', '2 corn tortillas', '1 cup gluten-free flour'], 'Gluten'), []);
  assert.deepEqual(hit(['2 lb butterflied chicken'], 'Milk'), []);
});

test('free text, plurals and diets', () => {
  assert.deepEqual(hit(['1 cup sliced strawberries'], 'strawberry'), ['strawberry']);
  assert.deepEqual(hit(['1 kiwi, peeled'], 'kiwis'), ['kiwis']);
  assert.deepEqual(hit(['1 cup heavy cream'], 'dairy allergy'), ['milk']);
  assert.deepEqual(hit(['1 cup heavy cream'], '', ['Dairy-free']), ['milk']);
  assert.deepEqual(hit(['8 oz spaghetti'], '', ['Gluten-free']), ['gluten']);
  assert.deepEqual(hit(['1 cup walnuts', '2 tbsp peanut oil'], 'nuts').sort(), ['peanuts', 'tree nuts']);
});
