import test from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.mjs';
test('h', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
  assert.equal(slugify('  A1 b2!! '), 'a1-b2');
  assert.equal(slugify('--x__y--'), 'x-y');
  assert.equal(slugify('2024 Plan'), '2024-plan');
  assert.equal(slugify(''), '');
});
