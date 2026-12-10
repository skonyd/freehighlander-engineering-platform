import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { executeApproverInit, parseApproverArgs } from '../lib/fh-approver.mjs';
import {
  executeRepoAccessSet,
  executeRepoAccessShow,
  parseRepoAccessArgs,
  verifyRepoAccessLog,
} from '../lib/fh-repo-access.mjs';

const PASS = 'correct horse battery';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-repoaccess-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await writeFile(
    path.join(root, '.freehighlander', 'repo-access.yaml'),
    '# keep this comment\nschema_version: 1\nproviders:\n  codex: { mode: snapshot }\n',
  );
  const env = { FH_APPROVER_HOME: path.join(root, 'approvers') };
  const queue = [PASS, PASS];
  await executeApproverInit({
    parsed: parseApproverArgs(['init', '--id', 'alice']),
    root,
    env,
    readPassphrase: async () => queue.shift(),
  });
  return { root, env };
}

const set = (ctx, provider, mode, extra = {}) =>
  executeRepoAccessSet({
    parsed: parseRepoAccessArgs([
      'set',
      provider,
      mode,
      '--by',
      extra.by ?? 'alice',
      '--reason',
      extra.reason ?? 'needs repo-wide review access',
    ]),
    root: ctx.root,
    env: ctx.env,
    readPassphrase: async () => PASS,
  });

test('set changes the policy, keeps comments, and appends a verifiable chained record', async () => {
  const ctx = await fixture();
  try {
    const first = await set(ctx, 'codex', 'worktree-read');
    assert.deepEqual([first.from, first.to, first.seq], ['snapshot', 'worktree-read', 1]);
    await set(ctx, 'claude-code', 'snapshot');
    const yaml = await readFile(path.join(ctx.root, '.freehighlander', 'repo-access.yaml'), 'utf8');
    assert.match(yaml, /# keep this comment/);
    const { policy, log } = await executeRepoAccessShow({ root: ctx.root });
    assert.equal(policy.providers.codex, 'worktree-read');
    assert.equal(policy.providers['claude-code'], 'snapshot');
    assert.deepEqual(
      log.map((r) => r.status),
      ['VALID', 'VALID'],
    );
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('tampering with the log is detected and blocks further changes', async () => {
  const ctx = await fixture();
  try {
    await set(ctx, 'codex', 'none');
    const file = path.join(ctx.root, '.freehighlander', 'repo-access.audit.jsonl');
    await writeFile(
      file,
      (await readFile(file, 'utf8')).replace('"to":"none"', '"to":"worktree-read"'),
    );
    assert.equal((await verifyRepoAccessLog(ctx.root))[0].status, 'INVALID');
    await assert.rejects(set(ctx, 'codex', 'snapshot'), /does not verify/);
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('untrusted approvers, bad modes and short reasons are refused without touching the policy', async () => {
  const ctx = await fixture();
  try {
    const before = await readFile(
      path.join(ctx.root, '.freehighlander', 'repo-access.yaml'),
      'utf8',
    );
    await assert.rejects(set(ctx, 'codex', 'none', { by: 'mallory' }), /not trusted/);
    await assert.rejects(set(ctx, 'BAD KEY', 'none'), /invalid provider key|Invalid|invalid/i);
    assert.throws(
      () =>
        parseRepoAccessArgs([
          'set',
          'codex',
          'write',
          '--by',
          'a',
          '--reason',
          'long enough reason',
        ]),
      /mode must be/,
    );
    assert.throws(
      () => parseRepoAccessArgs(['set', 'codex', 'none', '--by', 'a', '--reason', 'short']),
      /at least 10/,
    );
    assert.equal(
      await readFile(path.join(ctx.root, '.freehighlander', 'repo-access.yaml'), 'utf8'),
      before,
    );
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});
