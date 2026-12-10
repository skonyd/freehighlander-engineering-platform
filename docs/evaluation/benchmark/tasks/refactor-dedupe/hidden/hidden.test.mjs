import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatUser, formatOwner } from '../src/report.mjs';
test('h', () => {
  assert.equal(formatUser({ name: 'Alexandria Long', email: 'A@X.io' }), '[user] Alexandria... <a@x.io>');
  assert.equal(formatOwner({ name: ' Bob ', email: 'B@X.io' }), '[owner] Bob <b@x.io>');
  assert.equal((readFileSync(new URL('../src/report.mjs', import.meta.url), 'utf8').match(/slice\(0, 10\)/g) ?? []).length, 1, 'logic must exist once');
});
