import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../src/csv.mjs';
test('basic', () => assert.deepEqual(parseLine('a,b'), ['a', 'b']));
