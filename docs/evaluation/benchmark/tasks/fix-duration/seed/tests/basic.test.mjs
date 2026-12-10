import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration } from '../src/duration.mjs';
test('basic', () => assert.equal(parseDuration('2h'), 7200));
