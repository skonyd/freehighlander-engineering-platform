import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  executeFhReassign,
  executeFhResume,
  executeFhRun,
  formatReassign,
  parseFhRunArgs,
} from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const WORKFLOW = `
id: reassign-demo
version: 1.0.0
classification: PUBLIC
providers:
  down: { type: mock, failWith: quota_exhausted }
  alpha: { type: mock }
  beta: { type: mock }
bindings:
  plan-down: { provider: down, model: m-down }
  plan-alpha: { provider: alpha, model: m-alpha }
  review-beta: { provider: beta, model: m-beta }
  plan-beta: { provider: beta, model: m-beta }
roles:
  planner: { bindings: [plan-down], instructions: Plan it. }
  reviewer: { bindings: [review-beta], instructions: Review it., output: { type: verdict } }
nodes:
  - { id: plan, kind: MODEL, role: planner }
  - { id: review, kind: MODEL, role: reviewer }
edges:
  - { from: plan, to: review }
`;

async function sandbox() {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-reassign-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await cp(
    path.join(repo, '.freehighlander', 'data-policy.yaml'),
    path.join(root, '.freehighlander', 'data-policy.yaml'),
  );
  const file = path.join(root, 'wf.yaml');
  await writeFile(file, WORKFLOW);
  return { root, file };
}

const reassign = (root, runId, to, role = 'planner', reason = 'provider is out of quota') =>
  executeFhReassign({ parsed: { command: 'reassign', runId, role, to, reason }, root });

test('a failed role can be handed to another declared binding and the run continues', async () => {
  const { root, file } = await sandbox();
  try {
    const first = await executeFhRun({
      parsed: parseFhRunArgs([file, '--task', 'build it']),
      root,
      env: {},
    });
    assert.equal(first.result.status, 'FAILED');
    const runId = first.result.runId;

    const done = await reassign(root, runId, 'plan-alpha');
    assert.deepEqual(done.reset.sort(), ['plan', 'review']);
    assert.match(formatReassign(done), /role planner -> plan-alpha/);

    const resumed = await executeFhResume({ parsed: { command: 'resume', runId }, root, env: {} });
    assert.equal(resumed.result.status, 'COMPLETED');

    const state = JSON.parse(
      await readFile(path.join(root, '.freehighlander/runtime/runs', runId, 'state.json'), 'utf8'),
    );
    assert.equal(state.overrides.length, 1);
    assert.equal(state.overrides[0].recorded, true, 'announced in telemetry once');
    assert.equal(state.workflowHash, first.result.workflowHash, 'the workflow hash is untouched');
    const events = (await readFile(path.join(root, '.freehighlander/runtime/events.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === 'model.binding.changed');
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.role, 'planner');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unsafe or history-rewriting handovers are refused', async () => {
  const { root, file } = await sandbox();
  try {
    const first = await executeFhRun({
      parsed: parseFhRunArgs([file, '--task', 'build it']),
      root,
      env: {},
    });
    const runId = first.result.runId;
    await assert.rejects(reassign(root, runId, 'plan-nope'), /not declared in the workflow/);
    await assert.rejects(
      reassign(root, runId, 'plan-beta'),
      /not independent/,
      'planner on the reviewer model collapses independence',
    );
    await assert.rejects(
      reassign(root, runId, 'plan-alpha', 'planner', 'too short'),
      /at least 10/,
    );
    await assert.rejects(reassign(root, runId, 'plan-alpha', 'ghost'), /no role "ghost"/);

    await reassign(root, runId, 'plan-alpha');
    await executeFhResume({ parsed: { command: 'resume', runId }, root, env: {} });
    await assert.rejects(reassign(root, runId, 'plan-alpha'), /finished work is never rewritten/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reassign arguments are parsed and validated', () => {
  const parsed = parseFhRunArgs([
    'reassign',
    'run-12345678',
    '--role',
    'coder',
    '--to',
    'a,b',
    '--reason',
    'switching models',
  ]);
  assert.deepEqual(parsed, {
    command: 'reassign',
    runId: 'run-12345678',
    role: 'coder',
    to: 'a,b',
    reason: 'switching models',
  });
  assert.throws(
    () => parseFhRunArgs(['reassign', 'run-12345678', '--role', 'coder']),
    /--reason is required/,
  );
  assert.throws(() => parseFhRunArgs(['reassign', 'run-12345678', '--x', '1']), /unknown option/);
});

test("reassign without --to is a plain retry on the role's current bindings", async () => {
  const { root, file } = await sandbox();
  try {
    const first = await executeFhRun({
      parsed: parseFhRunArgs([file, '--task', 'build it']),
      root,
    });
    assert.equal(first.result.status, 'FAILED');
    const out = await executeFhReassign({
      parsed: {
        command: 'reassign',
        runId: first.result.runId,
        role: 'planner',
        reason: 'retry after the outage',
      },
      root,
    });
    assert.deepEqual(out.override.bindings, ['plan-down']);
    assert.ok(out.reset.includes('plan'));
    await assert.rejects(
      executeFhReassign({
        parsed: {
          command: 'reassign',
          runId: first.result.runId,
          role: 'ghost',
          reason: 'retry after the outage',
        },
        root,
      }),
      /no role "ghost"|no node uses role/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reassign --node retries one failed node; role/node/to combinations are validated', async () => {
  const { root, file } = await sandbox();
  try {
    const first = await executeFhRun({
      parsed: parseFhRunArgs([file, '--task', 'build it']),
      root,
    });
    const runId = first.result.runId;
    const out = await executeFhReassign({
      parsed: { command: 'reassign', runId, node: 'plan', reason: 'try the same model again' },
      root,
    });
    assert.equal(out.retry.nodeId, 'plan');
    assert.ok(out.reset.includes('plan'));
    assert.match(formatReassign(out), /retry node plan \(same bindings\)/);
    await assert.rejects(
      executeFhReassign({
        parsed: { command: 'reassign', runId, node: 'review', reason: 'review never failed here' },
        root,
      }),
      /only a FAILED node/,
    );
    const parse =
      (...args) =>
      () =>
        parseFhRunArgs(['reassign', runId, ...args]);
    assert.throws(parse('--reason', 'long enough reason'), /exactly one of --role or --node/);
    assert.throws(
      parse('--role', 'a', '--node', 'b', '--reason', 'long enough reason'),
      /exactly one/,
    );
    assert.throws(
      parse('--node', 'plan', '--to', 'x', '--reason', 'long enough reason'),
      /--to needs --role/,
    );
    assert.throws(parse('--node', 'plan'), /--reason is required/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
