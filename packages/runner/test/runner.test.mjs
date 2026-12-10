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
  evaluateGate,
  parseRunnableWorkflow,
  runWorkflow,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

function raw(overrides = {}) {
  return {
    id: 'wf',
    version: '1.0.0',
    classification: 'INTERNAL',
    roles: { writer: { model: 'm', instructions: 'Write.' } },
    nodes: [
      { id: 'a', kind: 'MODEL', role: 'writer' },
      { id: 'g', kind: 'GATE', gate: { type: 'contains', value: 'mock:writer' } },
    ],
    edges: [{ from: 'a', to: 'g' }],
    ...overrides,
  };
}

const base = (spec, extra = {}) => ({
  spec: parseRunnableWorkflow(spec),
  task: 'do the thing',
  provider: new MockProviderAdapter(),
  sink: new InMemoryEventSink(),
  dataPolicy,
  remote: false,
  ...extra,
});

test('model -> gate workflow completes, hashes artifacts and emits ordered events', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-runner-'));
  try {
    const options = base(raw(), { artifactDir: dir });
    const result = await runWorkflow(options);
    assert.equal(result.status, 'COMPLETED');
    assert.deepEqual(
      result.nodes.map((node) => [node.nodeId, node.state]),
      [
        ['a', 'PASSED'],
        ['g', 'PASSED'],
      ],
    );
    const artifact = result.nodes[0];
    assert.match(artifact.artifactHash, /^[0-9a-f]{64}$/);
    assert.match(await readFile(artifact.artifactPath, 'utf8'), /^\[mock:writer\]/);
    const types = options.sink.events.map((event) => event.type);
    assert.equal(types[0], 'run.started');
    assert.equal(types.at(-1), 'run.completed');
    assert.ok(types.includes('provider.egress.decision') && types.includes('artifact.created'));
    assert.ok(options.sink.events.every((event) => event.runId === result.runId));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failing gate fails the run and blocks successors', async () => {
  const spec = raw({
    nodes: [
      { id: 'a', kind: 'MODEL', role: 'writer' },
      { id: 'g', kind: 'GATE', gate: { type: 'regex', pattern: '^never$' } },
      { id: 'z', kind: 'MODEL', role: 'writer' },
    ],
    edges: [
      { from: 'a', to: 'g' },
      { from: 'g', to: 'z' },
    ],
  });
  const result = await runWorkflow(base(spec));
  assert.equal(result.status, 'FAILED');
  assert.deepEqual(
    result.nodes.map((node) => node.state),
    ['PASSED', 'FAILED', 'BLOCKED'],
  );
});

test('HUMAN node halts the run without granting authority', async () => {
  const spec = raw({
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
  const options = base(spec);
  const result = await runWorkflow(options);
  assert.equal(result.status, 'HUMAN_REQUIRED');
  assert.deepEqual(
    result.nodes.map((node) => node.state),
    ['PASSED', 'HUMAN_REQUIRED', 'PENDING'],
  );
  assert.ok(options.sink.events.some((event) => event.type === 'human.required'));
});

test('unsupported node kinds block instead of silently passing', async () => {
  const spec = raw({
    nodes: [
      { id: 'p', kind: 'CONDITION' },
      { id: 'a', kind: 'MODEL', role: 'writer' },
    ],
    edges: [{ from: 'p', to: 'a' }],
  });
  const result = await runWorkflow(base(spec));
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.nodes.find((node) => node.nodeId === 'p').detail, /not supported/);
});

test('remote egress is denied by policy unless the operator approves it', async () => {
  const denied = await runWorkflow(base(raw(), { remote: true }));
  assert.equal(denied.status, 'FAILED');
  assert.match(denied.nodes[0].detail, /egress denied/);

  const approved = await runWorkflow(
    base(raw(), {
      remote: true,
      policyApproved: true,
      egressGrant: {
        approverId: 'tester',
        signedAt: '2026-12-10T10:00:00.000Z',
        expiresAt: '2026-12-10T10:15:00.000Z',
      },
    }),
  );
  assert.equal(approved.status, 'COMPLETED');
  await assert.rejects(
    runWorkflow(base(raw(), { remote: true, policyApproved: true })),
    /requires the verified egressGrant/,
  );

  const secret = await runWorkflow(
    base(raw({ classification: 'SECRET' }), {
      remote: true,
      policyApproved: true,
      egressGrant: {
        approverId: 'tester',
        signedAt: '2026-12-10T10:00:00.000Z',
        expiresAt: '2026-12-10T10:15:00.000Z',
      },
    }),
  );
  assert.equal(secret.status, 'FAILED');
});

test('secrets are redacted before the provider sees the input', async () => {
  let seen = '';
  const provider = {
    id: 'spy',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async (request) => {
      seen = request.input;
      return { output: 'ok', model: request.model };
    },
  };
  await runWorkflow(
    base(raw(), {
      provider,
      task: 'call with Bearer abcdef0123456789token and password=hunter2hunter2',
    }),
  );
  assert.doesNotMatch(seen, /abcdef0123456789token|hunter2hunter2/);
});

test('provider failures become FAILED nodes with a classified, non-leaky event', async () => {
  for (const [kind, failureClass] of [
    ['quota_exhausted', 'quota'],
    ['rate_limited', 'rate_limit'],
    ['auth_unavailable', 'auth'],
    ['provider_unavailable', 'provider'],
    ['transport_failure', 'transport'],
    ['malformed_output', 'contract'],
    ['semantic_failure', 'semantic'],
    [undefined, 'unknown'],
  ]) {
    const provider = {
      id: 'broken',
      capabilities: () => new Set(),
      health: async () => ({ available: false }),
      invoke: async () => {
        throw Object.assign(new Error('secret-token-leak'), { kind });
      },
    };
    const options = base(raw(), { provider });
    const result = await runWorkflow(options);
    assert.equal(result.status, 'FAILED');
    const failed = options.sink.events.find(
      (event) => event.type === 'model.call.completed' && event.execution?.status === 'FAILED',
    );
    assert.equal(failed.execution.failureClass, failureClass);
    assert.doesNotMatch(JSON.stringify(options.sink.events), /secret-token-leak/);
  }
});

test('workflow parsing rejects malformed or unsafe definitions', () => {
  assert.throws(() => parseRunnableWorkflow(null), /must be an object/);
  assert.throws(() => parseRunnableWorkflow(raw({ nodes: 'x' })), /nodes must be an array/);
  assert.throws(
    () => parseRunnableWorkflow(raw({ nodes: [{ id: 'a', kind: 'MODEL' }], edges: [] })),
    /requires a role/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(raw({ nodes: [{ id: 'a', kind: 'MODEL', role: 'nope' }], edges: [] })),
    /unknown role/,
  );
  assert.throws(
    () => parseRunnableWorkflow(raw({ nodes: [{ id: 'g', kind: 'GATE' }], edges: [] })),
    /requires a gate spec/,
  );
  assert.throws(
    () => parseRunnableWorkflow(raw({ classification: 'TOPSECRET' })),
    /classification/,
  );
  assert.throws(() => parseRunnableWorkflow(raw({ roles: { w: { model: 'm' } } })), /instructions/);
  assert.throws(
    () =>
      parseRunnableWorkflow(
        raw({ nodes: [{ id: 'g', kind: 'GATE', gate: { type: 'x' } }], edges: [] }),
      ),
    /unknown gate type/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(
        raw({
          nodes: [{ id: 'g', kind: 'GATE', gate: { type: 'regex', pattern: '(' } }],
          edges: [],
        }),
      ),
    /./,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(
        raw({
          nodes: [{ id: 'a', kind: 'MODEL', role: 'writer' }],
          edges: [{ from: 'a', to: 'a' }],
        }),
      ),
    /self-cycle/,
  );
  const spec = parseRunnableWorkflow(
    raw({
      classification: undefined,
      roles: { writer: { model: 'm', effort: 'high', instructions: 'i' } },
    }),
  );
  assert.equal(spec.classification, 'INTERNAL');
  assert.equal(spec.roles.writer.effort, 'high');
});

test('gates evaluate deterministically', () => {
  assert.equal(evaluateGate({ type: 'nonEmpty' }, '  ').passed, false);
  assert.equal(evaluateGate({ type: 'nonEmpty' }, 'x').passed, true);
  assert.equal(evaluateGate({ type: 'contains', value: 'a' }, 'b').passed, false);
  assert.equal(evaluateGate({ type: 'regex', pattern: 'b+' }, 'abb').passed, true);
  assert.equal(evaluateGate({ type: 'regex', pattern: 'z' }, 'abb').passed, false);
});

test('mock provider is deterministic, offline and healthy', async () => {
  const provider = new MockProviderAdapter();
  assert.equal((await provider.health()).available, true);
  assert.equal(provider.capabilities().size, 0);
  const request = { logicalRole: 'r', input: 'a\nb', model: 'm', timeoutMs: 1 };
  assert.deepEqual(await provider.invoke(request), await provider.invoke(request));
});

function bindingSpec(overrides = {}) {
  return raw({
    providers: { prov1: { type: 'mock' }, prov2: { type: 'mock' } },
    bindings: {
      bind1: { provider: 'prov1', model: 'big' },
      bind2: { provider: 'prov2', model: 'small', effort: 'low', independenceGroup: 'g2' },
    },
    roles: { writer: { bindings: ['bind1', 'bind2'], instructions: 'Write.' } },
    ...overrides,
  });
}

function failing(id, kind) {
  return {
    id,
    capabilities: () => new Set(),
    health: async () => ({ available: false }),
    invoke: async () => {
      throw Object.assign(new Error('boom'), { kind });
    },
  };
}

test('availability failure advances to the fallback binding and is recorded', async () => {
  const options = base(bindingSpec(), {
    providers: {
      prov1: { adapter: failing('prov1', 'quota_exhausted'), remote: false },
      prov2: { adapter: new MockProviderAdapter('prov2'), remote: false },
    },
  });
  const result = await runWorkflow(options);
  assert.equal(result.status, 'COMPLETED');
  const types = options.sink.events.map((event) => event.type);
  assert.ok(types.includes('provider.unavailable'));
  const ok = options.sink.events.find(
    (event) => event.type === 'model.call.completed' && event.execution?.status === 'SUCCEEDED',
  );
  assert.equal(ok.model.bindingId, 'bind2');
  assert.equal(ok.execution.fallbackCount, 1);
  const started = options.sink.events.find((event) => event.type === 'run.started');
  assert.match(started.payload.bindingPlans.writer, /^[0-9a-f]{64}$/);
});

test('semantic or malformed failures never advance the fallback chain', async () => {
  for (const kind of ['semantic_failure', 'malformed_output', undefined]) {
    let secondCalled = false;
    const second = new MockProviderAdapter('prov2');
    const spy = {
      ...second,
      id: 'prov2',
      capabilities: () => new Set(),
      health: async () => ({ available: true }),
      invoke: async (r) => {
        secondCalled = true;
        return second.invoke(r);
      },
    };
    const result = await runWorkflow(
      base(bindingSpec(), {
        providers: {
          prov1: { adapter: failing('prov1', kind), remote: false },
          prov2: { adapter: spy, remote: false },
        },
      }),
    );
    assert.equal(result.status, 'FAILED');
    assert.equal(secondCalled, false);
  }
});

test('all bindings unavailable fails the node; egress-denied fallback is skipped', async () => {
  const exhausted = await runWorkflow(
    base(bindingSpec(), {
      providers: {
        prov1: { adapter: failing('prov1', 'rate_limited'), remote: false },
        prov2: { adapter: failing('prov2', 'transport_failure'), remote: false },
      },
    }),
  );
  assert.equal(exhausted.status, 'FAILED');
  assert.match(exhausted.nodes[0].detail, /transport_failure/);

  const denied = await runWorkflow(
    base(bindingSpec(), {
      providers: {
        prov1: { adapter: failing('prov1', 'quota_exhausted'), remote: false },
        prov2: { adapter: new MockProviderAdapter('prov2'), remote: true },
      },
    }),
  );
  assert.equal(denied.status, 'FAILED');
  assert.match(denied.nodes[0].detail, /egress denied/);
});

test('binding configuration errors are rejected before any model call', async () => {
  assert.throws(
    () =>
      parseRunnableWorkflow(bindingSpec({ bindings: { bind1: { provider: 'nope', model: 'm' } } })),
    /unknown provider/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(
        bindingSpec({ roles: { writer: { bindings: ['zz'], instructions: 'i' } } }),
      ),
    /unknown binding/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(
        bindingSpec({ roles: { writer: { bindings: [], instructions: 'i' } } }),
      ),
    /must not be empty/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(
        bindingSpec({ roles: { writer: { model: 'm', bindings: ['bind1'], instructions: 'i' } } }),
      ),
    /exactly one of/,
  );
  assert.throws(
    () => parseRunnableWorkflow(bindingSpec({ providers: { prov1: { type: 'x' } } })),
    /mock, openai-compatible, gemini, anthropic or cli/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow(bindingSpec({ providers: { prov1: { type: 'openai-compatible' } } })),
    /baseUrl/,
  );
  assert.throws(() => parseRunnableWorkflow(bindingSpec({ riskTier: 'LOW' })), /riskTier/);
  const spec = parseRunnableWorkflow(
    bindingSpec({
      riskTier: 'HIGH',
      providers: {
        prov1: { type: 'openai-compatible', baseUrl: 'http://h' },
        prov2: { type: 'mock', failWith: 'quota_exhausted' },
      },
    }),
  );
  assert.equal(spec.riskTier, 'HIGH');
  assert.equal(spec.providers.prov2.failWith, 'quota_exhausted');
  // provider not supplied to the runner
  await assert.rejects(runWorkflow(base(bindingSpec())), /not available to the runner/);
});

test('mock provider can simulate a failure kind', async () => {
  await assert.rejects(
    new MockProviderAdapter('m', 'quota_exhausted').invoke({
      logicalRole: 'r',
      input: 'x',
      model: 'm',
      timeoutMs: 1,
    }),
    (error) => error.kind === 'quota_exhausted',
  );
});
