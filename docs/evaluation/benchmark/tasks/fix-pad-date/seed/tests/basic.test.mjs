import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDate } from '../src/date.mjs';
test('basic', () => assert.equal(formatDate(new Date(Date.UTC(2024, 10, 25))), '2024-11-25'));
