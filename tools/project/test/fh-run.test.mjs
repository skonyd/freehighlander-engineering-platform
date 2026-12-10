import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildNamedProviders,
  executeFhCircuits,
  executeFhDecide,
  executeFhResume,
  executeFhRun,
  formatCircuits,
  formatDecideSummary,
  formatRunSummary,
  isLocalEndpoint,
  loadWorkflowFile,
  parseFhRunArgs,
  runExitCode,
} from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('argument parsing validates required inputs', () => {
  const parsed = parseFhRunArgs(['wf.yaml', '--task', 'x', '--json', '--allow-remote-egress']);
  assert.equal(parsed.file, 'wf.yaml');
  assert.equal(parsed.provider, 'mock');
  assert.equal(parsed.json, true);
  assert.equal(parsed.allowRemoteEgress, true);
  assert.throws(() => parseFhRunArgs(['--task', 'x']), /workflow file is required/);
  assert.throws(() => parseFhRunArgs(['wf.yaml']), /--task is required/);
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task']), /requires a value/);
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task', 'x', '--bogus']), /unknown option/);
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task', 'x', '--provider', 'z']), /mock or/);
  assert.throws(
    () => parseFhRunArgs(['wf.yaml', '--task', 'x', '--provider', 'openai-compatible']),
    /--base-url/,
  );
  const remote = parseFhRunArgs([
    'w',
    '--task',
    't',
    '--provider',
    'openai-compatible',
    '--base-url',
    'http://h/v1',
  ]);
  assert.equal(remote.baseUrl, 'http://h/v1');
});

test('local endpoint detection', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:1234/v1'), true);
  assert.equal(isLocalEndpoint('http://localhost:11434/v1'), true);
  assert.equal(isLocalEndpoint('http://[::1]:1/v1'), true);
  assert.equal(isLocalEndpoint('https://api.example.com/v1'), false);
});

test('fh run executes the shipped example offline and indexes the run in SQLite', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(runExitCode('COMPLETED'), 0);
    assert.equal(runExitCode('FAILED'), 1);
    assert.equal(runExitCode('HUMAN_REQUIRED'), 2);
    assert.match(formatRunSummary(outcome), /status=COMPLETED/);
    const events = (await readFile(outcome.eventsFile, 'utf8')).trim().split('\n');
    assert.ok(events.length >= 10);

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(outcome.databasePath);
    const row = db.prepare('SELECT status, model_call_count AS calls FROM runs').get();
    db.close();
    assert.deepEqual({ ...row }, { status: 'COMPLETED', calls: 2 });

    const workflow = await loadWorkflowFile(parsed.file);
    assert.equal(workflow.workflow.definition.id, 'plan-review');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run falls back across declared providers offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-fallback-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review-fallback.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    const events = (await readFile(outcome.eventsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.type === 'provider.unavailable'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('named providers use per-provider API keys and detect remote endpoints', () => {
  const providers = buildNamedProviders(
    {
      local: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' },
      cloud: { type: 'openai-compatible', baseUrl: 'https://api.example.com/v1' },
      fake: { type: 'mock' },
    },
    { FH_PROVIDER_API_KEY_CLOUD: 'k1', FH_PROVIDER_API_KEY: 'k0' },
  );
  assert.equal(providers.local.remote, false);
  assert.equal(providers.cloud.remote, true);
  assert.equal(providers.fake.remote, false);
  assert.equal(providers.cloud.adapter.id, 'cloud');
});

test('fh run halts at a HUMAN node, records a decision and resumes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-human-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-human-gate.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const first = await executeFhRun({ parsed, root, env: {} });
    assert.equal(first.result.status, 'HUMAN_REQUIRED');
    assert.match(formatRunSummary(first), /review:  npm run fh -- run decide/);
    const runId = first.result.runId;

    const review = parseFhRunArgs(['decide', runId, '--node', 'approve']);
    const reviewed = await executeFhDecide({ parsed: review, root });
    assert.equal(reviewed.recorded, false);
    assert.match(formatDecideSummary(reviewed, review), /reviewed output/);

    const stillHalted = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(stillHalted.result.status, 'HUMAN_REQUIRED');

    await assert.rejects(
      executeFhDecide({
        parsed: parseFhRunArgs(['decide', runId, '--node', 'approve', '--approve']),
        root,
      }),
      /--by/,
    );
    await assert.rejects(
      executeFhDecide({ parsed: parseFhRunArgs(['decide', runId, '--node', 'plan']), root }),
      /not awaiting/,
    );

    const decide = parseFhRunArgs([
      'decide',
      runId,
      '--node',
      'approve',
      '--approve',
      '--by',
      'tester',
    ]);
    const decided = await executeFhDecide({ parsed: decide, root });
    assert.equal(decided.recorded, true);
    assert.match(formatDecideSummary(decided, decide), /recorded APPROVE/);

    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(resumed.databasePath);
    const row = db.prepare('SELECT status FROM runs WHERE run_id = ?').get(runId);
    db.close();
    assert.equal(row.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('decide/resume argument parsing', () => {
  assert.throws(() => parseFhRunArgs(['decide']), /run id is required/);
  assert.throws(() => parseFhRunArgs(['decide', 'abcdefgh-1']), /--node is required/);
  assert.throws(
    () => parseFhRunArgs(['decide', 'abcdefgh-1', '--node', 'n', '--approve', '--deny']),
    /either/,
  );
  assert.throws(() => parseFhRunArgs(['resume', 'abcdefgh-1', '--wat']), /unknown option/);
  assert.throws(() => parseFhRunArgs(['resume', 'abcdefgh-1', '--by']), /requires a value/);
  assert.throws(
    () => parseFhRunArgs(['resume', 'abcdefgh-1', '--provider', 'openai-compatible']),
    /--base-url/,
  );
  const ok = parseFhRunArgs(['resume', 'abcdefgh-1', '--allow-remote-egress', '--json']);
  assert.equal(ok.command, 'resume');
  assert.equal(ok.allowRemoteEgress, true);
  assert.equal(parseFhRunArgs(['decide', 'abcdefgh-1', '--node', 'n', '--deny']).decision, 'DENY');
});

test('circuits command lists and resets persisted breaker state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-circuits-'));
  try {
    assert.match(
      formatCircuits(
        await executeFhCircuits({ parsed: parseFhRunArgs(['circuits']), root, nowMs: 0 }),
      ),
      /no circuit state/,
    );
    const { openFileCircuitStore } = await import('../../../packages/runner/dist/index.js');
    const store = await openFileCircuitStore(
      path.join(root, '.freehighlander', 'runtime', 'circuits.json'),
    );
    await store.save('alpha', {
      state: 'OPEN',
      consecutiveAvailabilityFailures: 3,
      openedAtMs: 0,
      nextProbeAtMs: 30_000,
    });
    await store.save('beta', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 });
    const listed = formatCircuits(
      await executeFhCircuits({ parsed: parseFhRunArgs(['circuits']), root, nowMs: 10_000 }),
    );
    assert.match(listed, /alpha\s+OPEN\s+failures=3\s+next probe in 20s/);
    const one = await executeFhCircuits({
      parsed: parseFhRunArgs(['circuits', '--reset', 'alpha']),
      root,
      nowMs: 0,
    });
    assert.deepEqual(Object.keys(one.circuits), ['beta']);
    assert.match(formatCircuits(one), /reset: alpha/);
    const all = await executeFhCircuits({
      parsed: parseFhRunArgs(['circuits', '--reset-all']),
      root,
      nowMs: 0,
    });
    assert.deepEqual(all.circuits, {});
    assert.throws(() => parseFhRunArgs(['circuits', '--reset']), /requires a value/);
    assert.throws(() => parseFhRunArgs(['circuits', '--reset', 'a', '--reset-all']), /either/);
    assert.throws(() => parseFhRunArgs(['circuits', '--x']), /unknown option/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run executes the shipped parallel fan-out/fan-in example offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-parallel-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'parallel-review.yaml'),
      '--task',
      'Review the health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(outcome.result.nodes.length, 7);
    assert.ok(outcome.result.nodes.every((node) => node.state === 'PASSED'));
    assert.match(formatRunSummary(outcome), /joined 3 branches/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run executes the verdict example and escalates NEEDS_HUMAN through decide/resume', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-verdict-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const example = path.join(repo, 'examples', 'workflows', 'code-review-verdict.yaml');
    const passed = await executeFhRun({
      parsed: parseFhRunArgs([example, '--task', 'Add a health endpoint']),
      root,
      env: {},
    });
    assert.equal(passed.result.status, 'COMPLETED');

    const { writeFile } = await import('node:fs/promises');
    const escalating = path.join(root, 'escalate.yaml');
    await writeFile(
      escalating,
      (await readFile(example, 'utf8')).replace('mockVerdict: PASS', 'mockVerdict: NEEDS_HUMAN'),
      'utf8',
    );
    const halted = await executeFhRun({
      parsed: parseFhRunArgs([escalating, '--task', 'Add a health endpoint']),
      root,
      env: {},
    });
    assert.equal(halted.result.status, 'HUMAN_REQUIRED');
    const runId = halted.result.runId;

    const review = parseFhRunArgs(['decide', runId, '--node', 'review']);
    const reviewed = await executeFhDecide({ parsed: review, root });
    assert.match(formatDecideSummary(reviewed, review), /NEEDS_HUMAN/);

    const decide = parseFhRunArgs([
      'decide',
      runId,
      '--node',
      'review',
      '--approve',
      '--by',
      'tester',
    ]);
    assert.equal((await executeFhDecide({ parsed: decide, root })).recorded, true);
    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run reports budget usage and the budgeted example completes offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-budget-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'budgeted-pipeline.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(outcome.result.state.budget.calls, 2);
    assert.match(
      formatRunSummary(outcome),
      /budget:  calls=2 tokens=\d+ cost=\$[\d.e-]+ elapsed=\d+s/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelled runs are resumable and report exit code 130', async () => {
  assert.equal(runExitCode('CANCELLED'), 130);
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-cancel-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const controller = new AbortController();
    controller.abort();
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const cancelled = await executeFhRun({ parsed, root, env: {}, signal: controller.signal });
    assert.equal(cancelled.result.status, 'CANCELLED');
    assert.match(formatRunSummary(cancelled), /cancelled: continue with/);
    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', cancelled.result.runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
