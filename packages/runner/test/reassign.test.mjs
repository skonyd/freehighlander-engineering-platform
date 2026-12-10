import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  MockProviderAdapter,
  applyRoleOverrides,
  createRoleOverride,
  normalizeRepoContextPath,
  parseRunnableWorkflow,
  createNodeRetry,
  reassignRoleInState,
  retryNodeInState,
  sha256Hex,
  runWorkflow,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const RAW = {
  id: 'reassign-unit',
  version: '1.0.0',
  classification: 'PUBLIC',
  providers: { down: { type: 'mock', failWith: 'quota_exhausted' }, alpha: { type: 'mock' } },
  bindings: {
    'plan-down': { provider: 'down', model: 'm1' },
    'plan-alpha': { provider: 'alpha', model: 'm2' },
  },
  roles: { planner: { bindings: ['plan-down'], instructions: 'Plan.' } },
  nodes: [{ id: 'plan', kind: 'MODEL', role: 'planner' }],
  edges: [],
};

const options = (spec) => ({
  spec,
  task: 'do it',
  sink: new InMemoryEventSink(),
  dataPolicy,
  remote: false,
  provider: new MockProviderAdapter(),
  providers: {
    down: { adapter: new MockProviderAdapter('down', 'quota_exhausted'), remote: false },
    alpha: { adapter: new MockProviderAdapter('alpha'), remote: false },
    beta: { adapter: new MockProviderAdapter('beta'), remote: false },
  },
});

test('createRoleOverride validates its input', () => {
  const ok = createRoleOverride({
    role: 'planner',
    bindings: ['plan-alpha'],
    reason: 'quota is out',
  });
  assert.equal(ok.role, 'planner');
  assert.throws(
    () => createRoleOverride({ role: '!', bindings: ['plan-alpha'], reason: 'quota is out' }),
    /invalid role/,
  );
  assert.throws(
    () => createRoleOverride({ role: 'planner', bindings: [], reason: 'quota is out' }),
    /one or more/,
  );
  assert.throws(
    () => createRoleOverride({ role: 'planner', bindings: ['a', 'a'], reason: 'quota is out' }),
    /distinct/,
  );
  assert.throws(
    () => createRoleOverride({ role: 'planner', bindings: ['!!'], reason: 'quota is out' }),
    /invalid binding id/,
  );
  assert.throws(
    () => createRoleOverride({ role: 'planner', bindings: ['plan-alpha'], reason: 'short' }),
    /at least/,
  );
});

test('applyRoleOverrides only picks declared bindings and does not mutate the input', () => {
  const override = createRoleOverride({
    role: 'planner',
    bindings: ['plan-alpha'],
    reason: 'quota is out',
  });
  assert.equal(applyRoleOverrides(RAW, undefined), RAW);
  const next = applyRoleOverrides(RAW, [override]);
  assert.deepEqual(next.roles.planner.bindings, ['plan-alpha']);
  assert.deepEqual(RAW.roles.planner.bindings, ['plan-down']);
  const bad = (patch, message) =>
    assert.throws(() => applyRoleOverrides(RAW, [{ ...override, ...patch }]), message);
  bad({ role: 'ghost' }, /no role/);
  bad({ bindings: ['nope'] }, /not declared/);
  assert.throws(
    () => applyRoleOverrides({ ...RAW, roles: { planner: { model: 'x' } } }, [override]),
    /no binding list/,
  );
});

test('a failed role resumes on the new binding; history is never rewritten; overrides are recorded once', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-reassign-unit-'));
  try {
    const first = await runWorkflow({ ...options(parseRunnableWorkflow(RAW)), artifactDir: dir });
    assert.equal(first.status, 'FAILED');
    const override = createRoleOverride({
      role: 'planner',
      bindings: ['plan-alpha'],
      reason: 'quota is out',
    });
    const spec = parseRunnableWorkflow(applyRoleOverrides(RAW, [override]));
    assert.throws(
      () => reassignRoleInState(first.state, spec.workflow, [], override),
      /no node uses role/,
    );
    const state = reassignRoleInState(first.state, spec.workflow, ['plan'], override);
    assert.deepEqual(state.overrides, [override]);
    const second = await runWorkflow({ ...options(spec), resume: state, artifactDir: dir });
    assert.equal(second.status, 'COMPLETED');
    assert.equal(second.state.overrides[0].recorded, true);
    const again = await runWorkflow({ ...options(spec), resume: second.state });
    assert.equal(again.events?.filter?.((e) => e.type === 'model.binding.changed').length ?? 0, 0);
    assert.throws(
      () => reassignRoleInState(second.state, spec.workflow, ['plan'], override),
      /finished work/,
    );
    assert.throws(
      () =>
        reassignRoleInState({ ...first.state, pendingHuman: { x: {} } }, spec, ['plan'], override),
      /human decision/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('repo context paths reject traversal, absolute, drive and control forms', () => {
  for (const bad of ['', '/etc/passwd', '~/x', 'a\b', 'a:b', '../x', 'a/../b', 'x'.repeat(5000)]) {
    assert.throws(
      () => normalizeRepoContextPath(bad),
      /repo context path|repository-relative|forbidden|\.\./,
    );
  }
  assert.equal(normalizeRepoContextPath('src/'), 'src/');
});

test('downstream nodes blocked behind the failed role are reset; unrelated state is kept; egress evidence is recorded on resume', async () => {
  const raw = {
    ...RAW,
    providers: { ...RAW.providers, beta: { type: 'mock' } },
    bindings: { ...RAW.bindings, 'rev-beta': { provider: 'beta', model: 'm3' } },
    roles: {
      ...RAW.roles,
      reviewer: { bindings: ['rev-beta'], instructions: 'Review.', output: { type: 'verdict' } },
    },
    nodes: [
      { id: 'plan', kind: 'MODEL', role: 'planner' },
      { id: 'review', kind: 'MODEL', role: 'reviewer' },
    ],
    edges: [{ from: 'plan', to: 'review' }],
  };
  const first = await runWorkflow(options(parseRunnableWorkflow(raw)));
  assert.equal(first.state.states.review, 'BLOCKED');
  const override = createRoleOverride({
    role: 'planner',
    bindings: ['plan-alpha'],
    reason: 'quota is out',
  });
  const spec = parseRunnableWorkflow(applyRoleOverrides(raw, [override]));
  const withUnrelated = {
    ...first.state,
    states: { ...first.state.states, other: 'PASSED' },
    outputs: { ...first.state.outputs, other: 'kept' },
  };
  const state = reassignRoleInState(withUnrelated, spec.workflow, ['plan'], override);
  assert.equal(state.states.other, 'PASSED');
  assert.equal(state.outputs.other, 'kept');
  assert.equal(state.states.plan, 'READY');
  assert.equal(state.states.review, 'PENDING');
  const sink = new InMemoryEventSink();
  const done = await runWorkflow({
    ...options(spec),
    sink,
    resume: state,
    policyApproved: true,
    egressGrant: {
      approverId: 'alice',
      signedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
  });
  assert.equal(done.status, 'COMPLETED');
  assert.ok(sink.events.some((e) => e.payload?.kind === 'EGRESS_OVERRIDE'));
  assert.ok(sink.events.some((e) => e.payload?.kind === 'role-reassigned'));
  await assert.rejects(
    runWorkflow({ ...options(spec), policyApproved: true }),
    /requires the verified egressGrant/,
  );
});

test('sha256Hex is the plain hex digest', () => {
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('resume is refused when repoContext or memory settings changed since the halt', async () => {
  const raw = {
    ...RAW,
    roles: { planner: { bindings: ['plan-alpha'], instructions: 'Plan.' } },
    nodes: [{ id: 'plan', kind: 'MODEL', role: 'planner', repoContext: { paths: ['src/'] } }],
  };
  const spec = parseRunnableWorkflow(raw);
  const result = await runWorkflow({
    ...options(spec),
    repoContext: {
      read: async () => ({ revision: 'a'.repeat(40), files: [], omitted: [], bytes: 0 }),
    },
    repoAccess: () => 'snapshot',
  });
  assert.match(result.state.contextHash, /^[0-9a-f]{64}$/);
  const widened = parseRunnableWorkflow({
    ...raw,
    nodes: [{ ...raw.nodes[0], repoContext: { paths: ['src/', 'docs/'] } }],
  });
  await assert.rejects(
    runWorkflow({ ...options(widened), resume: result.state }),
    /repoContext\/memory settings changed/,
  );
});

test('retrying one failed node keeps everything else and is recorded once in telemetry', async () => {
  const raw = {
    ...RAW,
    providers: {
      ...RAW.providers,
      flaky: { type: 'mock', failWith: 'quota_exhausted' },
      beta: { type: 'mock' },
    },
    bindings: {
      ...RAW.bindings,
      'plan-alpha': { provider: 'alpha', model: 'm2' },
      'rev-beta': { provider: 'beta', model: 'm3' },
    },
    roles: {
      planner: { bindings: ['plan-alpha'], instructions: 'Plan.' },
      reviewer: { bindings: ['rev-beta'], instructions: 'Review.', output: { type: 'verdict' } },
    },
    nodes: [
      { id: 'plan', kind: 'MODEL', role: 'planner' },
      { id: 'review', kind: 'MODEL', role: 'reviewer' },
    ],
    edges: [{ from: 'plan', to: 'review' }],
  };
  const spec = parseRunnableWorkflow(raw);
  // beta fails the first time (quota), then recovers: the node is retried with the same binding
  let betaCalls = 0;
  const flakyBeta = {
    id: 'beta',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async (request) => {
      betaCalls += 1;
      if (betaCalls === 1) {
        const error = new Error('quota');
        error.kind = 'quota_exhausted';
        throw error;
      }
      return {
        output: JSON.stringify({ verdict: 'PASS', reasons: ['fine'] }),
        model: request.model,
      };
    },
  };
  const opts = (sink) => ({
    ...options(spec),
    sink,
    providers: {
      alpha: { adapter: new MockProviderAdapter('alpha'), remote: false },
      beta: { adapter: flakyBeta, remote: false },
    },
  });
  const first = await runWorkflow(opts(new InMemoryEventSink()));
  assert.equal(first.state.states.plan, 'PASSED');
  assert.equal(first.state.states.review, 'FAILED');

  assert.throws(
    () =>
      retryNodeInState(
        first.state,
        spec.workflow,
        createNodeRetry({ nodeId: 'plan', reason: 'plan passed already' }),
      ),
    /only a FAILED node/,
  );
  assert.throws(
    () =>
      retryNodeInState(
        first.state,
        spec.workflow,
        createNodeRetry({ nodeId: 'ghost-node', reason: 'no such node here' }),
      ),
    /no node/,
  );
  assert.throws(
    () => createNodeRetry({ nodeId: '!', reason: 'long enough reason' }),
    /invalid node id/,
  );
  assert.throws(() => createNodeRetry({ nodeId: 'review', reason: 'short' }), /at least/);

  const state = retryNodeInState(
    first.state,
    spec.workflow,
    createNodeRetry({ nodeId: 'review', reason: 'quota came back' }),
  );
  assert.equal(state.states.plan, 'PASSED', 'accepted work is kept');
  assert.equal(state.states.review, 'PENDING', 'runs again once its predecessors are accepted');
  assert.equal(state.outputs.plan, first.state.outputs.plan);
  const sink = new InMemoryEventSink();
  const second = await runWorkflow({ ...opts(sink), resume: state });
  assert.equal(second.status, 'COMPLETED');
  assert.equal(sink.events.filter((e) => e.payload?.kind === 'NODE_RETRY').length, 1);
  assert.equal(second.state.retries[0].recorded, true);
  const sink2 = new InMemoryEventSink();
  await runWorkflow({ ...opts(sink2), resume: second.state });
  assert.equal(sink2.events.filter((e) => e.payload?.kind === 'NODE_RETRY').length, 0);
});

test('the human approval request is bound to the repoContext/memory settings only when they are used', async () => {
  const { buildNodeApprovalRequest, contextBindingOf } = await import('../dist/approval.js');
  const base = {
    runId: 'run-12345678',
    workflowHash: 'a'.repeat(64),
    bindingPlanHashes: { b: 'c'.repeat(64) },
    riskTier: 'HIGH',
    nodeId: 'approve',
    upstream: [{ id: 'diff', text: 'x' }],
  };
  const without = buildNodeApprovalRequest(base);
  const one = buildNodeApprovalRequest({ ...base, contextHash: 'd'.repeat(64) });
  const two = buildNodeApprovalRequest({ ...base, contextHash: 'e'.repeat(64) });
  assert.notEqual(one.runSnapshotHash, two.runSnapshotHash);
  assert.notEqual(one.runSnapshotHash, without.runSnapshotHash);
  assert.equal(buildNodeApprovalRequest(base).runSnapshotHash, without.runSnapshotHash);
  const hash = 'f'.repeat(64);
  assert.equal(contextBindingOf({ repoContexts: {}, memories: {} }, hash), undefined);
  assert.equal(contextBindingOf({ repoContexts: { n: {} }, memories: {} }, hash), hash);
  assert.equal(contextBindingOf({ repoContexts: {}, memories: { n: {} } }, hash), hash);
});

test('a halted run that uses repoContext rejects a decision made against a request without the binding', async () => {
  const raw = {
    ...RAW,
    roles: { planner: { bindings: ['plan-alpha'], instructions: 'Plan.' } },
    nodes: [
      { id: 'plan', kind: 'MODEL', role: 'planner', repoContext: { paths: ['src/'] } },
      { id: 'approve', kind: 'HUMAN' },
    ],
    edges: [{ from: 'plan', to: 'approve' }],
  };
  const spec = parseRunnableWorkflow(raw);
  const { buildNodeApprovalRequest, recordOperatorDecision } = await import('../dist/index.js');
  const run = () => ({
    ...options(spec),
    repoContext: {
      read: async () => ({ revision: 'a'.repeat(40), files: [], omitted: [], bytes: 0 }),
    },
    repoAccess: () => 'snapshot',
  });
  const halted = await runWorkflow(run());
  assert.equal(halted.status, 'HUMAN_REQUIRED');
  const request = buildNodeApprovalRequest({
    runId: halted.state.runId,
    workflowHash: halted.state.workflowHash,
    bindingPlanHashes: halted.state.bindingPlanHashes,
    riskTier: spec.riskTier,
    nodeId: 'approve',
    upstream: [{ id: 'plan', text: halted.state.outputs.plan }],
  });
  const decision = recordOperatorDecision(request, 'alice', 'APPROVE');
  const resumed = await runWorkflow({
    ...run(),
    resume: { ...halted.state, decisions: { approve: decision } },
  });
  assert.equal(resumed.status, 'HUMAN_REQUIRED', 'the decision was not accepted');
  assert.match(
    resumed.nodes.find((n) => n.nodeId === 'approve').detail,
    /stale evidence or invalid binding/,
  );
});
