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
    assert.match(result.nodes[0].detail, /not allowed snapshot repository access/);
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

const handle = () => {
  const calls = { released: 0 };
  return {
    calls,
    value: {
      dir: '/tmp/fh-export',
      revision: 'c'.repeat(40),
      treeHash: 'd'.repeat(64),
      files: 3,
      bytes: 99,
      omitted: 1,
      release: async () => {
        calls.released += 1;
      },
    },
  };
};

test('worktree-read hands the provider a read-only workspace, records the tree hash and always releases it', async () => {
  const exported = handle();
  const seen = [];
  const adapter = {
    id: 'alpha',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async (request) => {
      seen.push(request);
      return { output: 'done', model: request.model };
    },
  };
  const options = base({ alpha: adapter });
  const result = await runWorkflow({
    ...options,
    spec: parseRunnableWorkflow(workflow({ mode: 'worktree-read', paths: ['src/'] })),
    repoContext: { read: async () => SELECTION, openReadOnlyWorkspace: async () => exported.value },
    repoAccess: () => 'worktree-read',
  });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(seen[0].readOnlyWorkspace, '/tmp/fh-export');
  assert.match(
    seen[0].input,
    /read-only export of the repository at cccccccccccc \(3 files, tree dddddddddddd\)/,
  );
  assert.match(seen[0].input, /Start with: src\//);
  assert.doesNotMatch(seen[0].input, /=== FILE/, 'no file contents are pasted in this mode');
  assert.equal(exported.calls.released, 1);
  const event = options.sink.events.find((e) => e.payload.kind === 'repo-worktree');
  assert.equal(event.payload.treeHash, 'd'.repeat(64));
  assert.equal(event.payload.files, 3);
});

test('worktree-read needs the operator to grant worktree-read, not just snapshot', async () => {
  const exported = handle();
  const adapter = spy('alpha');
  const result = await runWorkflow({
    ...base({ alpha: adapter }),
    spec: parseRunnableWorkflow(workflow({ mode: 'worktree-read' })),
    repoContext: { read: async () => SELECTION, openReadOnlyWorkspace: async () => exported.value },
    repoAccess: () => 'snapshot',
  });
  assert.equal(result.status, 'FAILED');
  assert.match(result.nodes[0].detail, /not allowed worktree-read repository access/);
  assert.equal(adapter.inputs.length, 0);
  assert.equal(exported.calls.released, 0, 'nothing was exported');

  const noExport = await runWorkflow({
    ...base({ alpha: spy('alpha') }),
    spec: parseRunnableWorkflow(workflow({ mode: 'worktree-read' })),
    repoContext: { read: async () => SELECTION },
    repoAccess: () => 'worktree-read',
  });
  assert.match(noExport.nodes[0].detail, /cannot export a workspace/);
});

test('a snapshot node accepts a provider that is granted worktree-read; modes are validated', () => {
  const parsed = parseRunnableWorkflow(workflow({ mode: 'worktree-read' }));
  assert.equal(Object.values(parsed.repoContexts)[0].mode, 'worktree-read');
  assert.deepEqual(Object.values(parsed.repoContexts)[0].paths, []);
  assert.throws(
    () => parseRunnableWorkflow(workflow({ mode: 'write' })),
    /must be snapshot, worktree-read or worktree-write/,
  );
  assert.throws(() => parseRunnableWorkflow(workflow({ paths: [] })), /needs 1-40 entries/);
});

const changesWorkflow = (repoContext, output = { type: 'changes' }) => ({
  ...workflow(repoContext),
  roles: { coder: { bindings: ['b-alpha'], instructions: 'Write code.', output } },
});

test('worktree-write replaces the reply with the collected changes and releases the scratch copy', async () => {
  const exported = handle();
  let collected = 0;
  exported.value.collectChanges = async () => {
    collected += 1;
    return JSON.stringify({ summary: 'edited', files: [{ path: 'src/a.ts', content: 'x' }] });
  };
  const seen = [];
  const adapter = {
    id: 'alpha',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    invoke: async (request) => {
      seen.push(request);
      return { output: 'I changed things, trust me', model: request.model };
    },
  };
  const result = await runWorkflow({
    ...base({ alpha: adapter }),
    spec: parseRunnableWorkflow(changesWorkflow({ mode: 'worktree-write' })),
    repoContext: { read: async () => SELECTION, openWritableWorkspace: async () => exported.value },
    repoAccess: () => 'worktree-write',
  });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(seen[0].writableWorkspace, '/tmp/fh-export');
  assert.equal(seen[0].readOnlyWorkspace, undefined);
  assert.match(seen[0].input, /scratch copy of the repository/);
  assert.equal(collected, 1);
  assert.match(result.state.outputs.code, /"path": "src[/]a.ts"/);
  assert.doesNotMatch(result.state.outputs.code, /trust me/);
  assert.equal(exported.calls.released, 1);
});

test('worktree-write needs the grant, a changes role, a port that can export, and collectable edits', async () => {
  const exported = handle();
  exported.value.collectChanges = async () => {
    throw new Error('deleting files is not supported (1: src/a.ts)');
  };
  const run = (extra) =>
    runWorkflow({
      ...base({ alpha: spy('alpha') }),
      spec: parseRunnableWorkflow(changesWorkflow({ mode: 'worktree-write' }, extra.output)),
      repoContext: extra.port ?? {
        read: async () => SELECTION,
        openWritableWorkspace: async () => exported.value,
      },
      repoAccess: () => extra.grant,
    });
  const weak = await run({ grant: 'worktree-read' });
  assert.match(weak.nodes[0].detail, /not allowed worktree-write repository access/);
  const text = await run({ grant: 'worktree-write', output: { type: 'text' } });
  assert.match(text.nodes[0].detail, /needs the node role to declare output/);
  const noPort = await run({ grant: 'worktree-write', port: { read: async () => SELECTION } });
  assert.match(noPort.nodes[0].detail, /cannot export a workspace/);
  const bad = await run({ grant: 'worktree-write' });
  assert.equal(bad.status, 'FAILED');
  assert.match(bad.nodes[0].detail, /deleting files is not supported/);
  assert.equal(
    exported.calls.released,
    1,
    'the scratch copy is removed even when collection fails',
  );
});

test('a stronger grant covers weaker requests', async () => {
  const adapter = spy('alpha');
  const result = await runWorkflow({
    ...base({ alpha: adapter }),
    spec: parseRunnableWorkflow(workflow({ paths: ['src/'] })),
    repoContext: { read: async () => SELECTION },
    repoAccess: () => 'worktree-write',
  });
  assert.equal(result.status, 'COMPLETED');
});
