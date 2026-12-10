import assert from 'node:assert/strict';
import test from 'node:test';

import { FH_KUIKA_OPERATIONS_HTML } from '../dist/index.js';

test('FH-KUIKA Operations UI keeps filters local, persistent and accessible', () => {
  assert.match(FH_KUIKA_OPERATIONS_HTML, /id="attention-severity"/);
  assert.match(FH_KUIKA_OPERATIONS_HTML, /id="binding-state"/);
  assert.match(FH_KUIKA_OPERATIONS_HTML, /aria-label="Operations filters"/);
  assert.match(FH_KUIKA_OPERATIONS_HTML, /fh-kuika-operate-filters-v1/);
  assert.match(FH_KUIKA_OPERATIONS_HTML, /localStorage\.setItem/);
  assert.match(FH_KUIKA_OPERATIONS_HTML, /Filters are local UI state only/);
});
