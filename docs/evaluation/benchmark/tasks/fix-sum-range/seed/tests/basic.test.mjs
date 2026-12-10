import test from 'node:test';
import assert from 'node:assert/strict';
import { sumRange } from '../src/range.mjs';
test('basic', () => assert.equal(sumRange(1, 3), 6));
