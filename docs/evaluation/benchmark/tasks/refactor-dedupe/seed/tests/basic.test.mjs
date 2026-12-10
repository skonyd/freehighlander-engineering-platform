import test from 'node:test';
import assert from 'node:assert/strict';
import { formatUser, formatOwner } from '../src/report.mjs';
test('basic', () => {
  assert.equal(formatUser({ name: ' Al ', email: 'A@X.io' }), '[user] Al <a@x.io>');
  assert.equal(formatOwner({ name: 'Bob', email: 'B@X.io' }), '[owner] Bob <b@x.io>');
});
