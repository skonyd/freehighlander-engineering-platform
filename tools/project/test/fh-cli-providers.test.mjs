import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseRunnableWorkflow } from '../../../packages/runner/dist/index.js';
import { cliProvider, loadCliRegistry } from '../lib/fh-cli-providers.mjs';
import { buildNamedProviders } from '../lib/fh-run.mjs';

async function rootWith(yaml) {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-cliprov-'));
  await mkdir(path.join(root, '.freehighlander'));
  if (yaml !== undefined) {
    await writeFile(path.join(root, '.freehighlander', 'cli-providers.yaml'), yaml);
  }
  return root;
}

test('a missing registry is empty; a valid one is normalized with safe defaults', async () => {
  assert.deepEqual(await loadCliRegistry(await rootWith()), {});
  const registry = await loadCliRegistry(
    await rootWith(
      'schema_version: 1\nproviders:\n  tool:\n    executable: tool\n    model_flag: --model\n    output_file_flag: -o\n',
    ),
  );
  assert.deepEqual(registry.tool.env, ['PATH', 'HOME']);
  assert.equal(registry.tool.locality, 'REMOTE');
  assert.equal(registry.tool.modelFlag, '--model');
  assert.equal(registry.tool.outputFileFlag, '-o');
});

test('the shipped registry parses', async () => {
  const registry = await loadCliRegistry(path.resolve(import.meta.dirname, '../../..'));
  assert.ok(registry.codex && registry['claude-code']);
});

test('invalid registries are rejected', async () => {
  const bad = [
    ['not: yaml: [', /unreadable/],
    ['schema_version: 2\n', /schema_version: 1/],
    ['schema_version: 1\nproviders:\n  BAD:\n    executable: x\n', /id "BAD"/],
    ['schema_version: 1\nproviders:\n  a:\n    executable: /bin/sh\n', /bare executable/],
    [
      'schema_version: 1\nproviders:\n  a:\n    executable: x\n    model_flag: "; rm"\n',
      /invalid flag/,
    ],
    ['schema_version: 1\nproviders:\n  a:\n    executable: x\n    args: [1]\n', /array of strings/],
    [
      'schema_version: 1\nproviders:\n  a:\n    executable: x\n    env: ["A B"]\n',
      /invalid env key/,
    ],
    ['schema_version: 1\nproviders:\n  a:\n    executable: x\n    locality: MOON\n', /locality/],
    ['schema_version: 1\nproviders:\n  a:\n    executable: x\n    format: xml\n', /format must be/],
  ];
  for (const [yaml, message] of bad) {
    await assert.rejects(loadCliRegistry(await rootWith(yaml)), message);
  }
});

test('workflows reference registry ids only; unknown ids fail', () => {
  const spec = parseRunnableWorkflow({
    id: 'wf',
    version: '1.0.0',
    providers: { cc1: { type: 'cli', cli: 'codex' } },
    roles: { r: { model: 'm', instructions: 'x' } },
    nodes: [{ id: 'n', kind: 'MODEL', role: 'r' }],
    edges: [],
  });
  assert.equal(spec.providers.cc1.cli, 'codex');
  assert.throws(
    () =>
      parseRunnableWorkflow({
        id: 'wf',
        version: '1.0.0',
        providers: { cc1: { type: 'cli' } },
        roles: { r: { model: 'm', instructions: 'x' } },
        nodes: [{ id: 'n', kind: 'MODEL', role: 'r' }],
        edges: [],
      }),
    /cli/,
  );
  assert.throws(() => cliProvider('c', { cli: 'nope' }, {}, {}), /not in .freehighlander/);
  const built = buildNamedProviders(
    { c: { type: 'cli', cli: 'codex' } },
    {},
    {
      codex: { executable: 'codex', args: [], trailingArgs: [], env: ['PATH'], locality: 'LOCAL' },
    },
  );
  assert.equal(built.c.remote, false);
});
