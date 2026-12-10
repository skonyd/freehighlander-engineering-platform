import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  constrainByProjectBudget,
  executeFhUsage,
  formatUsage,
  loadProjectBudget,
  projectBudgetFile,
  readUsage,
  recordUsage,
  usageFile,
} from '../lib/fh-project-budget.mjs';
import { parseFhRunArgs } from '../lib/fh-run.mjs';

const spec = {
  providers: { 'codex-sub': { type: 'cli', cli: 'codex' }, other: { type: 'mock' } },
  budget: { roles: {}, warnAt: 0.8, providers: { other: { maxTokens: 50 } } },
};
const result = (runId, byProvider, tokens = 100) => ({
  runId,
  state: { budget: { tokens, calls: 2, costUsd: 0.5, byProvider } },
});

async function root(yaml) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-pb-'));
  await mkdir(path.join(dir, '.freehighlander'), { recursive: true });
  if (yaml) await writeFile(projectBudgetFile(dir), yaml);
  return dir;
}

const YAML =
  'schema_version: 1\nwindow_hours: 1\ntotal: { max_tokens: 1000 }\nproviders:\n  codex: { max_tokens: 300, max_calls: 10 }\n';

test('no project budget file means no constraint; invalid files are rejected', async () => {
  const dir = await root();
  const out = await constrainByProjectBudget({ root: dir, spec });
  assert.equal(out.spec, spec);
  const bad = [
    ['nope: [', /unreadable/],
    ['schema_version: 2\n', /schema_version/],
    ['schema_version: 1\nwindow_hours: 0\n', /window_hours/],
    ['schema_version: 1\nproviders:\n  "bad key!": { max_tokens: 1 }\n', /invalid/],
    ['schema_version: 1\ntotal: { max_tokens: -1 }\n', /positive number/],
    ['schema_version: 1\ntotal: { bogus: 1 }\n', /unknown key/],
    ['schema_version: 1\ntotal: 5\n', /must be an object/],
  ];
  for (const [yaml, message] of bad) {
    await assert.rejects(loadProjectBudget(await root(yaml)), message);
  }
});

test('usage is recorded per run (latest wins) and narrows the next run to what is left', async () => {
  const dir = await root(YAML);
  const t0 = new Date('2026-01-01T10:00:00Z');
  await recordUsage({
    root: dir,
    spec,
    result: result('r1', { 'codex-sub': { tokens: 60, calls: 1, costUsd: 0 } }, 60),
    now: t0,
  });
  await recordUsage({
    root: dir,
    spec,
    result: result('r1', { 'codex-sub': { tokens: 100, calls: 2, costUsd: 0 } }, 100),
    now: new Date(t0.getTime() + 1000),
  });
  assert.equal((await readUsage(dir)).length, 1);
  const { spec: narrowed, notes } = await constrainByProjectBudget({
    root: dir,
    spec,
    nowMs: t0.getTime() + 60_000,
  });
  assert.equal(narrowed.budget.providers['codex-sub'].maxTokens, 200);
  assert.equal(narrowed.budget.providers['codex-sub'].maxModelCalls, 8);
  assert.equal(narrowed.budget.providers.other.maxTokens, 50);
  assert.equal(narrowed.budget.run.maxTokens, 900);
  assert.match(notes[0], /project budget codex/);
  const status = await executeFhUsage({ root: dir, nowMs: t0.getTime() + 60_000 });
  assert.match(formatUsage(status), /codex\s+tokens=100\/300 calls=2\/10/);
  // outside the window the usage no longer counts
  const later = await constrainByProjectBudget({
    root: dir,
    spec,
    nowMs: t0.getTime() + 2 * 3_600_000,
  });
  assert.equal(later.spec.budget.providers['codex-sub'].maxTokens, 300);
});

test('an exhausted scope refuses the run; a recorded override allows it', async () => {
  const dir = await root(YAML);
  const now = new Date();
  await recordUsage({
    root: dir,
    spec,
    result: result('r1', { 'codex-sub': { tokens: 300, calls: 2, costUsd: 0 } }, 300),
    now,
  });
  await assert.rejects(constrainByProjectBudget({ root: dir, spec }), /exhausted for codex/);
  const ok = await constrainByProjectBudget({
    root: dir,
    spec,
    override: 'finishing the release before quota resets',
  });
  assert.match(ok.notes[0], /IGNORED by operator override/);
  await recordUsage({
    root: dir,
    spec,
    result: result('r2', {}, 5000),
    now,
    override: 'finishing the release before quota resets',
  });
  await assert.rejects(constrainByProjectBudget({ root: dir, spec }), /exhausted \(total/);
  assert.match(await readFile(usageFile(dir), 'utf8'), /finishing the release/);
});

test('usage tolerates torn lines, missing budgets and plain output', async () => {
  const dir = await root();
  await mkdir(path.join(dir, '.freehighlander', 'runtime'), { recursive: true });
  await writeFile(usageFile(dir), '{"runId":"a"\n\n{"runId":"b","at":"2026-01-01T00:00:00Z"}\n');
  assert.equal((await readUsage(dir)).length, 1);
  await recordUsage({ root: dir, spec, result: { runId: 'x', state: {} } });
  const status = await executeFhUsage({ root: dir });
  assert.match(formatUsage(status), /no project budget configured/);
});

test('cli flag parsing', () => {
  const parsed = parseFhRunArgs([
    'wf.yaml',
    '--task',
    't',
    '--ignore-project-budget',
    'release deadline, quota resets tomorrow',
  ]);
  assert.match(parsed.ignoreProjectBudget, /release deadline/);
  assert.deepEqual(parseFhRunArgs(['usage']), { command: 'usage' });
});
