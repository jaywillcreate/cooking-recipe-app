import test from 'node:test';
import assert from 'node:assert/strict';
import { rank, rankAll, MIN_SCORE } from '../lib/fdcRank';

const hit = (description: string, dataType = 'SR Legacy') => ({ fdcId: 1, description, dataType });

test('a shared descriptor alone is not a match', () => {
  assert.equal(rank('ground cumin', hit('Emu, ground, raw')), 0);
  assert.equal(rank('ají amarillo paste', hit('Nuts, almond paste')), 0);
  assert.equal(rank('sesame oil', hit('Oil, olive, salad or cooking')), 0);
  assert.equal(rank('red onion', hit('Cabbage, red, raw')), 0);
});

test('the real food still wins', () => {
  assert.ok(rank('ground cumin', hit('Spices, cumin seed')) >= MIN_SCORE);
  assert.ok(rank('red onion', hit('Onions, raw')) >= MIN_SCORE);
  assert.ok(rank('olive oil', hit('Oil, olive, salad or cooking')) >= MIN_SCORE);
  assert.ok(rank('lime juice', hit('Lime juice, raw')) >= MIN_SCORE);
  assert.ok(rank('garlic', hit('Garlic, raw')) >= MIN_SCORE);
  const best = rankAll('ground cumin', [hit('Emu, ground, raw'), hit('Spices, cumin seed'), hit('Beef, ground, 80% lean meat')])[0]!;
  assert.equal(best.hit.description, 'Spices, cumin seed');
});

test('a descriptor still helps pick the right form', () => {
  const best = rankAll('tomato paste', [hit('Tomatoes, red, ripe, raw'), hit('Tomato products, canned, paste, without salt added')])[0]!;
  assert.match(best.hit.description, /paste/);
});

test('a term that is only a descriptor is ranked as before', () => {
  assert.ok(rank('butter', hit('Butter, salted')) >= MIN_SCORE);
});
