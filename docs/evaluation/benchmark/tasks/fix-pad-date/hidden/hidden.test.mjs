import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDate } from '../src/date.mjs';
test('h', () => {
  assert.equal(formatDate(new Date(Date.UTC(2024, 0, 5))), '2024-01-05');
  assert.equal(formatDate(new Date(Date.UTC(2024, 10, 25))), '2024-11-25');
  assert.equal(formatDate(new Date(Date.UTC(999, 11, 9))), '0999-12-09');
});
