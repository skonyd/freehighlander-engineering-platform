import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import { parseRunnableWorkflow, runWorkflow } from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Provider that records overlap; delay per logical role; optional failing roles. */
function trackedProvider({ delays = {}, failing = [] } = {}) {
  const stats = { active: 0, max: 0, order: [] };
  return {
    stats,
    adapter: {
      id: 'mock',
      capabilities: () => new Set(),
      health: async () => ({ available: true }),
      invoke: async (request) => {
        stats.active += 1;
        stats.max = Math.max(stats.max, stats.active);
        await sleep(delays[request.logicalRole] ?? 15);
        stats.active -= 1;
        stats.order.push(request.logicalRole);
        if (failing.includes(request.logicalRole)) {
          throw Object.assign(new Error('x'), { kind: 'semantic_failure' });
        }
        return { output: `out-${request.logicalRole}`, model: request.model };
      },
    },
  };
}

function fanOut({ branches = 2, maxConcurrency, extraNodes = [], extraEdges = [] } = {}) {
  const ids = Array.from({ length: branches }, (_, index) => `b${index}`);
  return {
    id: 'wf',
    version: '1.0.0',
    roles: Object.fromEntries(
      [...ids, 'root', 'solo', 'final'].map((id) => [id, { model: 'm', instructions: id }]),
    ),
    nodes: [
      { id: 'root', kind: 'MODEL', role: 'root' },
      { id: 'fork', kind: 'PARALLEL', ...(maxConcurrency ? { maxConcurrency } : {}) },
      ...ids.map((id) => ({ id, kind: 'MODEL', role: id })),
      { id: 'join', kind: 'AGGREGATE' },
      { id: 'final', kind: 'MODEL', role: 'final' },
      ...extraNodes,
    ],
    edges: [
      { from: 'root', to: 'fork' },
      ...ids.map((id) => ({ from: 'fork', to: id })),
      ...ids.map((id) => ({ from: id, to: 'join' })),
      { from: 'join', to: 'final' },
      ...extraEdges,
    ],
  };
}

const run = (rawSpec, provider, extra = {}) =>
  runWorkflow({
    spec: parseRunnableWorkflow(rawSpec),
    task: 't',
    provider: provider.adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    ...extra,
  });

test('branches run concurrently, bounded, and the join is deterministic', async () => {
  const provider = trackedProvider({ delays: { b0: 60, b1: 5 } });
  const result = await run(fanOut({ branches: 2 }), provider);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(provider.stats.max, 2, 'two branches overlapped');
  // b1 finishes before b0, but the merged output is ordered by node id, not completion order.
  assert.ok(provider.stats.order.indexOf('b1') < provider.stats.order.indexOf('b0'));
  const joined = result.state.outputs.join;
  assert.ok(joined.indexOf('--- b0 ---') < joined.indexOf('--- b1 ---'));
  assert.match(joined, /out-b0/);
  assert.equal(result.nodes.find((node) => node.nodeId === 'join').detail, 'joined 2 branches');
  assert.match(result.nodes.find((node) => node.nodeId === 'fork').detail, /fan-out to 2/);
});

test('maxConcurrency bounds the number of simultaneous branches', async () => {
  const limited = trackedProvider();
  await run(fanOut({ branches: 4, maxConcurrency: 2 }), limited);
  assert.equal(limited.stats.max, 2);

  const serial = trackedProvider();
  await run(fanOut({ branches: 3, maxConcurrency: 1 }), serial);
  assert.equal(serial.stats.max, 1);

  const wide = trackedProvider();
  await run(fanOut({ branches: 3 }), wide);
  assert.equal(wide.stats.max, 3);
});

test('a failing branch blocks the join while sibling branches still complete', async () => {
  const provider = trackedProvider({ failing: ['b0'] });
  const result = await run(fanOut({ branches: 2 }), provider);
  assert.equal(result.status, 'FAILED');
  const states = Object.fromEntries(result.nodes.map((node) => [node.nodeId, node.state]));
  assert.equal(states.b0, 'FAILED');
  assert.equal(states.b1, 'PASSED');
  assert.equal(states.join, 'BLOCKED');
  assert.equal(states.final, 'BLOCKED');
});

test('nodes outside the parallel scope never overlap with branches', async () => {
  const provider = trackedProvider({ delays: { b0: 30, b1: 30, solo: 30 } });
  const result = await run(
    fanOut({
      branches: 2,
      extraNodes: [{ id: 'solo', kind: 'MODEL', role: 'solo' }],
    }),
    provider,
  );
  assert.equal(result.status, 'COMPLETED');
  assert.equal(provider.stats.max, 2, 'solo must not run alongside the two branches');
});

test('a fatal runtime error stops scheduling and is rethrown after in-flight work settles', async () => {
  const provider = trackedProvider();
  const sink = {
    events: [],
    async append(event) {
      this.events.push(event);
      if (event.type === 'artifact.created' && event.payload.nodeId === 'join') {
        throw new Error('sink exploded');
      }
    },
  };
  await assert.rejects(run(fanOut({ branches: 2 }), provider, { sink }), /sink exploded/);
  assert.ok(!provider.stats.order.includes('final'), 'no node starts after the fatal error');
});

test('parallel workflow definitions are validated', () => {
  const base = fanOut({ branches: 2 });
  assert.throws(
    () =>
      parseRunnableWorkflow({
        ...base,
        nodes: base.nodes.map((n) => (n.id === 'fork' ? { ...n, maxConcurrency: 0 } : n)),
      }),
    /maxConcurrency/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow({
        ...base,
        nodes: base.nodes.map((n) => (n.id === 'fork' ? { ...n, maxConcurrency: 99 } : n)),
      }),
    /between 1 and 16/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow({
        ...base,
        edges: base.edges.filter((e) => !(e.from === 'fork' && e.to === 'b1')),
      }),
    /at least 2 outgoing/,
  );
  assert.throws(
    () =>
      parseRunnableWorkflow({
        ...base,
        edges: base.edges.filter((e) => !(e.from === 'b1' && e.to === 'join')),
      }),
    /at least 2 incoming/,
  );
  assert.equal(parseRunnableWorkflow(base).parallel.fork.maxConcurrency, 4);
});
