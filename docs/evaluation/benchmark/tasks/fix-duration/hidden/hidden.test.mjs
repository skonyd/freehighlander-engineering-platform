import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../src/duration.mjs';
test('h', () => {
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(parseDuration('45s'), 45);
  assert.equal(parseDuration('1h2m3s'), 3723);
  assert.equal(parseDuration('90m'), 5400);
  assert.equal(parseDuration(''), 0);
});
