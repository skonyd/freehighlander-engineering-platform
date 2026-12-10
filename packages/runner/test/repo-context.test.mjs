import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  MockProviderAdapter,
  normalizeRepoContextPath,
  parseRunnableWorkflow,
  renderRepoContextBlock,
  runWorkflow,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const workflow = (repoContext, providerIds = ['alpha']) => ({
  id: 'repo-context-demo',
  version: '1.0.0',
  classification: 'PUBLIC',
  providers: Object.fromEntries(providerIds.map((id) => [id, { type: 'mock' }])),
  bindings: Object.fromEntries(
    providerIds.map((id) => [`b-${id}`, { provider: id, model: 'model-x' }]),
  ),
  roles: { coder: { bindings: providerIds.map((id) => `b-${id}`), instructions: 'Write code.' } },
  nodes: [{ id: 'code', kind: 'MODEL', role: 'coder', ...(repoContext ? { repoContext } : {}) }],
  edges: [],
});

const spy = (id) => {
  const inputs = [];
  return {
    inputs,
    id,
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async (request) => {
      inputs.push(request.input);
      return { output: 'done', model: request.model };
    },
  };
};

const port = (selection) => ({
  calls: [],
  async read(request) {
    this.calls.push(request);
    return selection;
  },
});

const SELECTION = {
  revision: 'a'.repeat(40),
  files: [{ path: 'src/a.ts', content: 'export const a = 1;', sha256: 'b'.repeat(64), bytes: 19 }],
  omitted: [{ path: '.env', reason: 'denied_path' }],
  bytes: 19,
};

const base = (providers) => ({
  task: 'Add b',
  sink: new InMemoryEventSink(),
  dataPolicy,
  remote: false,
  provider: new MockProviderAdapter(),
  providers: Object.fromEntries(
    Object.entries(providers).map(([id, adapter]) => [id, { adapter, remote: false }]),
  ),
});

test('a node receives the harness-read snapshot as quoted data, recorded by hash in telemetry', async () => {
  const adapter = spy('alpha');
  const reader = port(SELECTION);
  const options = base({ alpha: adapter });
  const result = await runWorkflow({
    ...options,
    spec: parseRunnableWorkflow(workflow({ paths: ['src/'], maxBytes: 4096 })),
    repoContext: reader,
    repoAccess: () => 'snapshot',
  });
  assert.equal(result.status, 'COMPLETED');
  assert.deepEqual(reader.calls, [{ paths: ['src/'], maxBytes: 4096 }]);
  assert.match(adapter.inputs[0], /read-only snapshot at aaaaaaaaaaaa/);
  assert.match(adapter.inputs[0], /=== FILE src\/a\.ts \(sha256 bbbbbbbbbbbbbbbb, 19 bytes\) ===/);
  assert.match(adapter.inputs[0], /export const a = 1;/);
  assert.match(adapter.inputs[0], /Not included: \.env \(denied_path\)/);

  const event = options.sink.events.find((e) => e.payload.kind === 'repo-snapshot');
  assert.equal(event.type, 'context.packet.built');
  assert.equal(event.payload.revision, SELECTION.revision);
  assert.deepEqual(event.payload.files, [{ path: 'src/a.ts', sha256: 'b'.repeat(64), bytes: 19 }]);
  assert.equal(
    JSON.stringify(event.payload).includes('export const'),
    false,
    'no content in telemetry',
  );
});

test('without an operator allowance the node fails closed and the provider sees nothing', async () => {
  for (const repoAccess of [undefined, () => 'none']) {
    const adapter = spy('alpha');
    const result = await runWorkflow({
      ...base({ alpha: adapter }),
      spec: parseRunnableWorkflow(workflow({ paths: ['src/a.ts'] })),
      repoContext: port(SELECTION),
      ...(repoAccess ? { repoAccess } : {}),
    });
    assert.equal(result.status, 'FAILED');
    assert.match(result.nodes[0].detail, /not allowed to receive repository context/);
    assert.equal(adapter.inputs.length, 0);
  }
});

test('every provider that could serve the role must be allowed, fallbacks included', async () => {
  const primary = spy('alpha');
  const fallback = spy('beta');
  const result = await runWorkflow({
    ...base({ alpha: primary, beta: fallback }),
    spec: parseRunnableWorkflow(workflow({ paths: ['src/a.ts'] }, ['alpha', 'beta'])),
    repoContext: port(SELECTION),
    repoAccess: (key) => (key === 'alpha' ? 'snapshot' : 'none'),
  });
  assert.equal(result.status, 'FAILED');
  assert.match(result.nodes[0].detail, /provider "beta"/);
  assert.equal(primary.inputs.length + fallback.inputs.length, 0);
});

test('requesting repo context without a port fails closed; nodes without it are untouched', async () => {
  const adapter = spy('alpha');
  const missing = await runWorkflow({
    ...base({ alpha: adapter }),
    spec: parseRunnableWorkflow(workflow({ paths: ['src/a.ts'] })),
    repoAccess: () => 'snapshot',
  });
  assert.equal(missing.status, 'FAILED');
  assert.match(missing.nodes[0].detail, /no repo context port is configured/);

  const plain = await runWorkflow({
    ...base({ alpha: adapter }),
    spec: parseRunnableWorkflow(workflow(undefined)),
  });
  assert.equal(plain.status, 'COMPLETED');
  assert.doesNotMatch(adapter.inputs[0], /Repository context/);
});

test('repoContext requests are validated at load time', () => {
  const bad = (repoContext) => () => parseRunnableWorkflow(workflow(repoContext));
  assert.throws(bad({ paths: [] }), /needs 1-40 entries/);
  assert.throws(bad({ paths: ['a', 'a'] }), /must be distinct/);
  assert.throws(bad({ paths: ['../secrets'] }), /not a plain relative path/);
  assert.throws(bad({ paths: ['/etc/passwd'] }), /must be repository-relative/);
  assert.throws(bad({ paths: ['C:/x'] }), /forbidden characters/);
  assert.throws(bad({ paths: ['a\\b'] }), /forbidden characters/);
  assert.throws(bad({ paths: ['src/*.ts'] }), /forbidden characters/);
  assert.throws(bad({ paths: ['a'], maxBytes: 10 }), /between 1024 and 524288/);
  assert.throws(bad({ paths: ['a'], extra: 1 }), /unknown key "extra"/);
  assert.throws(bad('nope'), /must be an object/);

  const gate = workflow(undefined);
  gate.nodes = [
    { id: 'g', kind: 'GATE', gate: { type: 'nonEmpty' }, repoContext: { paths: ['a'] } },
  ];
  assert.throws(() => parseRunnableWorkflow(gate), /only valid on MODEL nodes/);

  assert.deepEqual(normalizeRepoContextPath('src/dir/'), 'src/dir/');
  assert.equal(
    Object.values(parseRunnableWorkflow(workflow({ paths: ['a.ts'] })).repoContexts)[0].maxBytes,
    32768,
  );
});

test('an empty selection renders nothing', () => {
  assert.equal(renderRepoContextBlock({ ...SELECTION, files: [], omitted: [], bytes: 0 }), '');
});
