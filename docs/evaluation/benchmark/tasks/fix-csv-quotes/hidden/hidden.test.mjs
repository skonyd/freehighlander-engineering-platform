import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../src/csv.mjs';
test('h', () => {
  assert.deepEqual(parseLine('a,b'), ['a', 'b']);
  assert.deepEqual(parseLine('"x,y",z'), ['x,y', 'z']);
  assert.deepEqual(parseLine('"say ""hi""",k'), ['say "hi"', 'k']);
  assert.deepEqual(parseLine(',,'), ['', '', '']);
});
