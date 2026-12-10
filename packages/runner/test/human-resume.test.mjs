import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  MockProviderAdapter,
  buildNodeApprovalRequest,
  parseRunnableWorkflow,
  readRunState,
  recordOperatorDecision,
  runStatePath,
  runWorkflow,
  withDecision,
  writeRunState,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const raw = () => ({
  id: 'wf',
  version: '1.0.0',
  riskTier: 'HIGH',
  roles: { writer: { model: 'm', instructions: 'Write.' } },
  nodes: [
    { id: 'a', kind: 'MODEL', role: 'writer' },
    { id: 'h', kind: 'HUMAN' },
    { id: 'z', kind: 'MODEL', role: 'writer' },
  ],
  edges: [
    { from: 'a', to: 'h' },
    { from: 'h', to: 'z' },
  ],
});

const options = (extra = {}) => ({
  spec: parseRunnableWorkflow(raw()),
  task: 'ship it',
  provider: new MockProviderAdapter(),
  sink: new InMemoryEventSink(),
  dataPolicy,
  remote: false,
  ...extra,
});

function requestFor(state, spec = parseRunnableWorkflow(raw())) {
  return buildNodeApprovalRequest({
    runId: state.runId,
    workflowHash: state.workflowHash,
    bindingPlanHashes: state.bindingPlanHashes,
    riskTier: spec.riskTier,
    nodeId: 'h',
    upstream: [{ id: 'a', text: state.outputs.a }],
  });
}

async function halted() {
  const result = await runWorkflow(options());
  assert.equal(result.status, 'HUMAN_REQUIRED');
  return result.state;
}

test('halt records an exact-binding approval request in state and telemetry', async () => {
  const sink = new InMemoryEventSink();
  const state = await runWorkflow(options({ sink })).then((result) => result.state);
  assert.equal(state.states.h, 'HUMAN_REQUIRED');
  assert.equal(state.states.z, 'PENDING');
  const request = requestFor(state);
  assert.equal(state.pendingHuman.h.requestHash, request.requestHash);
  const event = sink.events.find((entry) => entry.type === 'human.required');
  assert.equal(event.payload.requestHash, request.requestHash);
});

test('approved decision resumes the run and records human.decision', async () => {
  const state = await halted();
  const decision = recordOperatorDecision(requestFor(state), 'ozgur', 'APPROVE');
  const sink = new InMemoryEventSink();
  const result = await runWorkflow(options({ sink, resume: withDecision(state, 'h', decision) }));
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.runId, state.runId);
  assert.equal(result.nodes.find((node) => node.nodeId === 'h').detail, 'approved by ozgur');
  assert.ok(sink.events.some((event) => event.type === 'human.decision'));
  assert.ok(!sink.events.some((event) => event.type === 'run.started'));
});

test('denied decision fails the node and blocks successors', async () => {
  const state = await halted();
  const decision = recordOperatorDecision(requestFor(state), 'ozgur', 'DENY');
  const result = await runWorkflow(options({ resume: withDecision(state, 'h', decision) }));
  assert.equal(result.status, 'FAILED');
  assert.deepEqual(
    result.nodes.map((node) => [node.nodeId, node.state]),
    [
      ['a', 'PASSED'],
      ['h', 'FAILED'],
      ['z', 'BLOCKED'],
    ],
  );
});

test('resume without a decision stays halted', async () => {
  const state = await halted();
  const result = await runWorkflow(options({ resume: state }));
  assert.equal(result.status, 'HUMAN_REQUIRED');
});

test('a decision made on different evidence is rejected as stale', async () => {
  const state = await halted();
  const decision = recordOperatorDecision(requestFor(state), 'ozgur', 'APPROVE');
  const tampered = {
    ...withDecision(state, 'h', decision),
    outputs: { ...state.outputs, a: 'changed' },
  };
  const result = await runWorkflow(options({ resume: tampered }));
  assert.equal(result.status, 'HUMAN_REQUIRED');
  assert.match(result.nodes.find((node) => node.nodeId === 'h').detail, /rejected/);
});

test('a forged decision hash is rejected', async () => {
  const state = await halted();
  const decision = recordOperatorDecision(requestFor(state), 'ozgur', 'DENY');
  const forged = { ...decision, decision: 'APPROVE' };
  const result = await runWorkflow(options({ resume: withDecision(state, 'h', forged) }));
  assert.equal(result.status, 'HUMAN_REQUIRED');
});

test('resume is refused when the workflow changed', async () => {
  const state = await halted();
  const changed = raw();
  changed.version = '1.0.1';
  await assert.rejects(
    runWorkflow(options({ spec: parseRunnableWorkflow(changed), resume: state })),
    /workflow changed/,
  );
});

test('withDecision validates the target node and request binding', async () => {
  const state = await halted();
  const decision = recordOperatorDecision(requestFor(state), 'ozgur', 'APPROVE');
  assert.throws(() => withDecision(state, 'a', decision), /not awaiting/);
  assert.throws(
    () => withDecision(state, 'h', { ...decision, requestHash: 'x'.repeat(64) }),
    /does not match/,
  );
});

test('run state round-trips through a private file and rejects bad ids / corrupt files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-state-'));
  try {
    const state = await halted();
    const file = await writeRunState(dir, state);
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
    } // POSIX file modes only
    assert.deepEqual(await readRunState(dir, state.runId), state);
    assert.equal(runStatePath(dir, state.runId), file);
    assert.throws(() => runStatePath(dir, '../escape'), /invalid run id/);
    await assert.rejects(readRunState(dir, 'aaaaaaaa-0000'), /not found/);
    await writeRunState(dir, { ...state, runId: 'bbbbbbbb-0000', workflowHash: '' });
    await assert.rejects(readRunState(dir, 'bbbbbbbb-0000'), /invalid/);
    const corrupt = await writeRunState(dir, { ...state, runId: 'cccccccc-0000' });
    await writeFile(corrupt, '{not json', 'utf8');
    await assert.rejects(readRunState(dir, 'cccccccc-0000'), /unreadable/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
