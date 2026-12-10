import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  InMemoryCircuitStore,
  MockProviderAdapter,
  openFileCircuitStore,
  parseRunnableWorkflow,
  runWorkflow,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const raw = (extra = {}) => ({
  id: 'wf',
  version: '1.0.0',
  circuitBreaker: { failureThreshold: 2, openDurationMs: 1_000 },
  providers: { prim: { type: 'mock' }, back: { type: 'mock' } },
  bindings: {
    'b-prim': { provider: 'prim', model: 'big' },
    'b-back': { provider: 'back', model: 'small' },
  },
  roles: { writer: { bindings: ['b-prim', 'b-back'], instructions: 'Write.' } },
  nodes: [{ id: 'a', kind: 'MODEL', role: 'writer' }],
  edges: [],
  ...extra,
});

function flaky(id) {
  const state = { calls: 0, failing: true };
  return {
    state,
    adapter: {
      id,
      capabilities: () => new Set(),
      health: async () => ({ available: !state.failing }),
      invoke: async (request) => {
        state.calls += 1;
        if (state.failing)
          throw Object.assign(new Error('down'), { kind: 'rate_limited', retryAfterMs: 5 });
        return { output: 'ok', model: request.model };
      },
    },
  };
}

function setup() {
  const prim = flaky('prim');
  const back = new MockProviderAdapter('back');
  const store = new InMemoryCircuitStore();
  const clock = { now: 0 };
  const run = (sink = new InMemoryEventSink()) =>
    runWorkflow({
      spec: parseRunnableWorkflow(raw()),
      task: 't',
      provider: new MockProviderAdapter(),
      providers: {
        prim: { adapter: prim.adapter, remote: false },
        back: { adapter: back, remote: false },
      },
      sink,
      dataPolicy,
      remote: false,
      circuitStore: store,
      nowMs: () => clock.now,
    }).then((result) => ({ result, sink }));
  return { prim, store, clock, run };
}

test('circuit opens after the threshold, skips the provider, then probes and closes', async () => {
  const { prim, store, clock, run } = setup();

  await run();
  await run();
  assert.equal(prim.state.calls, 2);
  assert.equal(store.load('prim').state, 'OPEN');

  clock.now = 100;
  const skipped = await run();
  assert.equal(skipped.result.status, 'COMPLETED');
  assert.equal(prim.state.calls, 2, 'open circuit must not call the provider');
  assert.ok(
    skipped.sink.events.some(
      (event) => event.type === 'provider.unavailable' && event.payload.reason === 'CIRCUIT_OPEN',
    ),
  );

  prim.state.failing = false;
  clock.now = 5_000;
  const probed = await run();
  const types = probed.sink.events.map((event) => event.type);
  assert.ok(types.includes('provider.circuit.half_opened'));
  assert.ok(types.includes('provider.circuit.closed'));
  assert.equal(store.load('prim').state, 'CLOSED');
  assert.equal(prim.state.calls, 3);
});

test('a failed half-open probe re-opens the circuit; semantic failures never trip it', async () => {
  const { prim, store, clock, run } = setup();
  await run();
  await run();
  clock.now = 5_000;
  const failedProbe = await run();
  assert.ok(failedProbe.sink.events.some((event) => event.type === 'provider.circuit.opened'));
  assert.equal(store.load('prim').state, 'OPEN');

  const semantic = {
    id: 'prim',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async () => {
      throw Object.assign(new Error('x'), { kind: 'semantic_failure' });
    },
  };
  const fresh = new InMemoryCircuitStore();
  for (let index = 0; index < 4; index += 1) {
    await runWorkflow({
      spec: parseRunnableWorkflow(
        raw({ providers: { prim: { type: 'mock' }, back: { type: 'mock' } } }),
      ),
      task: 't',
      provider: new MockProviderAdapter(),
      providers: {
        prim: { adapter: semantic, remote: false },
        back: { adapter: new MockProviderAdapter('back'), remote: false },
      },
      sink: new InMemoryEventSink(),
      dataPolicy,
      remote: false,
      circuitStore: fresh,
    });
  }
  assert.notEqual(fresh.load('prim')?.state, 'OPEN');
  assert.ok(prim.state.calls >= 3);
});

test('when every circuit is open the node fails without calling any provider', async () => {
  const { prim, store, clock, run } = setup();
  await store.save('prim', {
    state: 'OPEN',
    consecutiveAvailabilityFailures: 2,
    openedAtMs: 0,
    nextProbeAtMs: 10_000,
  });
  await store.save('back', {
    state: 'OPEN',
    consecutiveAvailabilityFailures: 2,
    openedAtMs: 0,
    nextProbeAtMs: 10_000,
  });
  clock.now = 1;
  const { result } = await run();
  assert.equal(result.status, 'FAILED');
  assert.match(result.nodes[0].detail, /circuit open/);
  assert.equal(prim.state.calls, 0);
});

test('file circuit store persists privately, resets, and fails closed on corruption', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-circuits-'));
  try {
    const file = path.join(dir, 'nested', 'circuits.json');
    const store = await openFileCircuitStore(file);
    assert.deepEqual(store.all(), {});
    await store.save('prov', { state: 'CLOSED', consecutiveAvailabilityFailures: 1 });
    await store.save('other', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 });
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
    } // POSIX file modes only

    const reopened = await openFileCircuitStore(file);
    assert.equal(reopened.load('prov').consecutiveAvailabilityFailures, 1);
    await reopened.reset('prov');
    assert.equal(reopened.load('prov'), undefined);
    await reopened.reset();
    assert.deepEqual((await openFileCircuitStore(file)).all(), {});

    await writeFile(file, '{oops', 'utf8');
    await assert.rejects(openFileCircuitStore(file), /unreadable or invalid/);
    await writeFile(file, JSON.stringify({ 'bad id!': { state: 'OPEN' } }), 'utf8');
    await assert.rejects(openFileCircuitStore(file), /unreadable or invalid/);
    await writeFile(file, '[]', 'utf8');
    await assert.rejects(openFileCircuitStore(file), /unreadable or invalid/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('circuitBreaker config is validated and defaults apply', () => {
  assert.equal(
    parseRunnableWorkflow(raw({ circuitBreaker: undefined })).circuitBreaker.failureThreshold,
    3,
  );
  assert.throws(
    () => parseRunnableWorkflow(raw({ circuitBreaker: { failureThreshold: 0 } })),
    /failureThreshold/,
  );
  assert.throws(
    () => parseRunnableWorkflow(raw({ circuitBreaker: { openDurationMs: -1 } })),
    /openDurationMs/,
  );
});

test('concurrent saves from parallel branches never lose or corrupt circuit state', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-circuits-race-'));
  try {
    const file = path.join(dir, 'circuits.json');
    const store = await openFileCircuitStore(file);
    const ids = Array.from({ length: 24 }, (_, index) => `provider-${index}`);
    await Promise.all(
      ids.map((id) => store.save(id, { state: 'CLOSED', consecutiveAvailabilityFailures: 0 })),
    );
    const reopened = await openFileCircuitStore(file);
    assert.deepEqual(Object.keys(reopened.all()).sort(), [...ids].sort());
    // a failed write rejects its own caller but does not poison later writes through the same store
    const blockedDir = path.join(dir, 'blocked');
    const resilient = await openFileCircuitStore(path.join(blockedDir, 'circuits.json'));
    await writeFile(blockedDir, 'a file where the directory should be', 'utf8');
    await assert.rejects(
      resilient.save('a-provider', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 }),
    );
    await assert.rejects(
      resilient.save('b-provider', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 }),
    );
    await rm(blockedDir);
    await resilient.save('c-provider', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 });
    assert.ok(
      'c-provider' in (await openFileCircuitStore(path.join(blockedDir, 'circuits.json'))).all(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
