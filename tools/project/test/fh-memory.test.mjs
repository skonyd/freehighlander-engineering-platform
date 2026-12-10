import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  executeApproverInit,
  executeApproverRevoke,
  parseApproverArgs,
} from '../lib/fh-approver.mjs';
import { executeFhCheck } from '../lib/fh-check.mjs';
import {
  createMemoryPort,
  executeMemoryAdd,
  executeMemoryList,
  executeMemoryRemove,
  formatMemoryList,
  memoryFile,
  parseMemoryArgs,
  readMemoryStore,
} from '../lib/fh-memory.mjs';
import { executeFhRun, parseFhRunArgs } from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PASS = 'correct horse battery';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-memory-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await cp(
    path.join(repo, '.freehighlander', 'data-policy.yaml'),
    path.join(root, '.freehighlander', 'data-policy.yaml'),
  );
  const home = path.join(root, 'approvers');
  const env = { FH_APPROVER_HOME: home };
  const init = (args, ...secrets) => {
    const queue = [...secrets];
    return executeApproverInit({
      parsed: parseApproverArgs(['init', ...args]),
      root,
      env,
      readPassphrase: async () => queue.shift(),
    });
  };
  await init(['--id', 'alice'], PASS, PASS);
  await init(
    ['--id', 'bob', '--sponsor', 'alice'],
    PASS,
    'bobs long passphrase',
    'bobs long passphrase',
  );
  return { root, env };
}

test('add, list and remove entries signed by trusted approvers', async () => {
  const { root, env } = await fixture();
  try {
    const add = (extra, pass = PASS) =>
      executeMemoryAdd({
        parsed: parseMemoryArgs(['add', ...extra]),
        root,
        env,
        readPassphrase: async () => pass,
      });

    assert.equal(
      formatMemoryList(await executeMemoryList({ parsed: parseMemoryArgs(['list']), root })),
      'no memory entries',
    );
    const entry = await add([
      '--tag',
      'conventions',
      '--by',
      'alice',
      '--text',
      'Use pnpm, never npm.',
    ]);
    assert.equal(entry.approverId, 'alice');
    await writeFile(path.join(root, 'note.txt'), 'Run `make check` before every commit.\n');
    const fromFile = await add(['--tag', 'conventions', '--by', 'alice', '--file', 'note.txt']);

    await assert.rejects(
      add(['--tag', 'conventions', '--by', 'mallory', '--text', 'x y']),
      /not trusted/,
    );
    await assert.rejects(
      add(['--tag', 'conventions', '--by', 'alice', '--text', 'x y'], 'wrong passphrase!!'),
      /incorrect passphrase/,
    );
    await assert.rejects(add(['--tag', 'Bad Tag', '--by', 'alice', '--text', 'x y']), /memory tag/);
    await assert.rejects(
      add(['--tag', 'conventions', '--by', 'alice', '--text', '   ']),
      /must not be empty/,
    );
    await assert.rejects(
      add(['--tag', 'conventions', '--by', 'alice', '--file', 'missing.txt']),
      /ENOENT/,
    );

    let rows = await executeMemoryList({ parsed: parseMemoryArgs(['list']), root });
    assert.deepEqual(
      rows.map((r) => [r.id, r.status]),
      [
        [entry.id, 'VALID'],
        [fromFile.id, 'VALID'],
      ],
    );
    assert.match(formatMemoryList(rows), /conventions\s+alice\s+Use pnpm/);
    assert.equal(
      (await executeMemoryList({ parsed: parseMemoryArgs(['list', '--tag', 'security']), root }))
        .length,
      0,
    );

    const port = await createMemoryPort({ root });
    assert.equal((await port.entries()).length, 2);

    // tampering with the committed file is detected, not trusted
    const store = await readMemoryStore(root);
    store.entries[0].text = 'Use npm, never pnpm.';
    await writeFile(memoryFile(root), JSON.stringify(store), 'utf8');
    rows = await executeMemoryList({ parsed: parseMemoryArgs(['list']), root });
    assert.equal(rows.find((r) => r.id === entry.id).status, 'INVALID');
    assert.equal((await (await createMemoryPort({ root })).entries()).length, 1);
    store.entries[0].text = 'Use pnpm, never npm.';
    await writeFile(memoryFile(root), JSON.stringify(store), 'utf8');

    // signed removal; unknown ids are refused
    await assert.rejects(
      executeMemoryRemove({
        parsed: parseMemoryArgs(['remove', 'mem-nope', '--by', 'alice']),
        root,
        env,
        readPassphrase: async () => PASS,
      }),
      /not found/,
    );
    await executeMemoryRemove({
      parsed: parseMemoryArgs(['remove', entry.id, '--by', 'alice']),
      root,
      env,
      readPassphrase: async () => PASS,
    });
    rows = await executeMemoryList({ parsed: parseMemoryArgs(['list']), root });
    assert.equal(rows.find((r) => r.id === entry.id).status, 'REMOVED');
    assert.equal((await (await createMemoryPort({ root })).entries()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('entries of a revoked approver stop reaching prompts', async () => {
  const { root, env } = await fixture();
  try {
    await executeMemoryAdd({
      parsed: parseMemoryArgs([
        'add',
        '--tag',
        'conventions',
        '--by',
        'bob',
        '--text',
        'Deploy on Fridays.',
      ]),
      root,
      env,
      readPassphrase: async () => 'bobs long passphrase',
    });
    assert.equal((await (await createMemoryPort({ root })).entries()).length, 1);
    await executeApproverRevoke({
      parsed: parseApproverArgs(['revoke', '--id', 'bob', '--by', 'alice']),
      root,
      env,
      readPassphrase: async () => PASS,
    });
    assert.equal((await (await createMemoryPort({ root })).entries()).length, 0);
    const rows = await executeMemoryList({ parsed: parseMemoryArgs(['list']), root });
    assert.equal(rows[0].status, 'UNTRUSTED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a workflow run injects verified memory and check reports what it will find', async () => {
  const { root, env } = await fixture();
  try {
    await executeMemoryAdd({
      parsed: parseMemoryArgs([
        'add',
        '--tag',
        'conventions',
        '--by',
        'alice',
        '--text',
        'Always write tests first.',
      ]),
      root,
      env,
      readPassphrase: async () => PASS,
    });
    const workflow = path.join(root, 'memory.yaml');
    await writeFile(
      workflow,
      `id: memory-flow
version: 1.0.0
roles:
  writer: { model: m, instructions: Write. }
nodes:
  - { id: a, kind: MODEL, role: writer, memory: { tags: [conventions, missing-tag] } }
edges: []
`,
    );
    const outcome = await executeFhRun({
      parsed: parseFhRunArgs([workflow, '--task', 't']),
      root,
      env: {},
    });
    assert.equal(outcome.result.status, 'COMPLETED');
    const events = (await readFile(outcome.eventsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const packet = events.find((e) => e.type === 'context.packet.built');
    assert.equal(packet.payload.entries.length, 1);

    const report = await executeFhCheck({
      parsed: parseFhRunArgs(['check', workflow]),
      root,
      env: {},
      health: false,
    });
    assert.deepEqual(report.memory.tags, { conventions: 1, 'missing-tag': 0 });
    assert.ok(
      report.warnings.some((w) => /no verified memory entries for tag "missing-tag"/.test(w)),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('memory argument parsing and store errors', async () => {
  assert.throws(() => parseMemoryArgs(['nope']), /unknown memory command/);
  assert.throws(() => parseMemoryArgs(['add', '--by', 'a', '--text', 'x']), /--tag is required/);
  assert.throws(() => parseMemoryArgs(['add', '--tag', 'ok-tag', '--text', 'x']), /--by/);
  assert.throws(() => parseMemoryArgs(['add', '--tag', 'ok-tag', '--by', 'a']), /exactly one of/);
  assert.throws(
    () => parseMemoryArgs(['add', '--tag', 'ok-tag', '--by', 'a', '--text', 'x', '--file', 'f']),
    /exactly one of/,
  );
  assert.throws(() => parseMemoryArgs(['add', '--tag']), /requires a value/);
  assert.throws(() => parseMemoryArgs(['add', '--wat']), /unknown option/);
  assert.throws(
    () => parseMemoryArgs(['add', 'stray', '--tag', 'ok-tag', '--by', 'a', '--text', 'x']),
    /unexpected arguments/,
  );
  assert.throws(() => parseMemoryArgs(['remove']), /entry id is required/);
  assert.throws(() => parseMemoryArgs(['remove', 'mem-1']), /--by/);
  assert.throws(() => parseMemoryArgs(['list', 'stray']), /unexpected arguments/);
  assert.equal(parseMemoryArgs(['remove', 'mem-1', '--by', 'a']).id, 'mem-1');
  assert.equal(
    parseMemoryArgs(['add', '--tag', 'ok-tag', '--by', 'a', '--text', '--starts-with-dashes']).text,
    '--starts-with-dashes',
  );

  const root = await mkdtemp(path.join(tmpdir(), 'fh-memory-err-'));
  try {
    await mkdir(path.dirname(memoryFile(root)), { recursive: true });
    await writeFile(memoryFile(root), '{broken', 'utf8');
    await assert.rejects(readMemoryStore(root), /memory store is unreadable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
