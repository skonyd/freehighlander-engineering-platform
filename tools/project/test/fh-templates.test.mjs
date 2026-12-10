import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadWorkflowFile, parseFhRunArgs } from '../lib/fh-run.mjs';
import {
  TEMPLATES,
  executeFhInit,
  formatInit,
  listTemplates,
  parseInitArgs,
  templateFilesExist,
} from '../lib/fh-templates.mjs';

test('every template exists and parses as a runnable workflow', async () => {
  assert.equal(await templateFilesExist(), true);
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-init-'));
  try {
    for (const name of Object.keys(TEMPLATES)) {
      const { created } = await executeFhInit({
        parsed: parseInitArgs(['init', name]),
        cwd: dir,
      });
      const spec = await loadWorkflowFile(created);
      assert.ok(spec.workflow.workflowHash, name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('init refuses to overwrite, rejects unknown names and lists templates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-init-'));
  try {
    const parsed = parseFhRunArgs(['init', 'plan-review', '--out', 'sub/mine.yaml']);
    const result = await executeFhInit({ parsed, cwd: dir });
    assert.match(await readFile(result.created, 'utf8'), /id: plan-review/);
    assert.match(formatInit(result), /next: fh run check/);
    await assert.rejects(executeFhInit({ parsed, cwd: dir }), /already exists/);
    await assert.rejects(
      executeFhInit({ parsed: parseInitArgs(['init', 'nope']), cwd: dir }),
      /unknown template "nope"/,
    );
    const listed = await executeFhInit({ parsed: parseInitArgs(['init', '--list']), cwd: dir });
    assert.equal(listed.templates.length, listTemplates().length);
    assert.match(formatInit(listed), /code-change\s+plan, code/);
    assert.throws(() => parseInitArgs(['init']), /template name is required/);
    assert.throws(() => parseInitArgs(['init', 'a', 'b']), /only one template/);
    assert.throws(() => parseInitArgs(['init', 'a', '--x']), /unknown option/);
    assert.throws(() => parseInitArgs(['init', 'a', '--out']), /--out needs a path/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
