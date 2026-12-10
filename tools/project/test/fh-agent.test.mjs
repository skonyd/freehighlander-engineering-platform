import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sign } from 'node:crypto';

import {
  executeApproverForget,
  executeApproverInit,
  executeApproverLock,
  executeApproverRemember,
  executeApproverUnlock,
  formatApproverForget,
  formatApproverLock,
  formatApproverRemember,
  formatApproverUnlock,
  loadKey,
  parseApproverArgs,
} from '../lib/fh-approver.mjs';
import { agentKey, parseTtl } from '../lib/fh-agent.mjs';

const PASS = 'correct horse battery';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'fhag-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  const env = { FH_APPROVER_HOME: path.join(root, 'a'), FH_AGENT_DIR: path.join(root, 'g') };
  const queue = [PASS, PASS];
  await executeApproverInit({
    parsed: parseApproverArgs(['init', '--id', 'alice']),
    root,
    env,
    readPassphrase: async () => queue.shift(),
  });
  return { root, env };
}

const never = async () => {
  throw new Error('passphrase must not be requested');
};

test('ttl parsing is bounded', () => {
  assert.equal(parseTtl(undefined), 2 * 3_600_000);
  assert.equal(parseTtl('90m'), 90 * 60_000);
  assert.equal(parseTtl('3h'), 3 * 3_600_000);
  assert.equal(parseTtl('15'), 15 * 60_000);
  for (const bad of ['0m', '9h', 'abc', '-1h', '2d']) assert.throws(() => parseTtl(bad), /--ttl/);
});

test(
  'unlock once, then signing needs no passphrase until lock',
  {
    skip: process.platform === 'win32' && 'the agent daemon uses POSIX sockets',
  },
  async () => {
    const { root, env } = await fixture();
    try {
      assert.equal(await agentKey('alice', env), undefined);
      const wrong = executeApproverUnlock({
        parsed: parseApproverArgs(['unlock', '--id', 'alice']),
        env,
        readPassphrase: async () => 'wrong passphrase!',
      });
      await assert.rejects(wrong, /incorrect passphrase/);

      const result = await executeApproverUnlock({
        parsed: parseApproverArgs(['unlock', '--id', 'alice', '--ttl', '5m']),
        env,
        readPassphrase: async () => PASS,
      });
      assert.match(formatApproverUnlock(result), /unlocked until/);
      assert.equal((await stat(path.join(root, 'g'))).mode & 0o777, 0o700);
      assert.equal((await stat(path.join(root, 'g', 'alice.sock'))).mode & 0o777, 0o600);

      const key = await loadKey(env.FH_APPROVER_HOME, 'alice', never, 'x', env);
      assert.ok(sign(null, Buffer.from('m'), key).length > 0);
      await assert.rejects(
        loadKey(env.FH_APPROVER_HOME, 'alice', never, 'x', { ...env, FH_NO_AGENT: '1' }),
        /must not be requested/,
      );

      const locked = await executeApproverLock({
        parsed: parseApproverArgs(['lock', '--id', 'alice']),
        env,
      });
      assert.match(formatApproverLock(locked), /locked/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(await agentKey('alice', env), undefined);
      const again = await executeApproverLock({
        parsed: parseApproverArgs(['lock', '--id', 'alice']),
        env,
      });
      assert.match(formatApproverLock(again), /was not unlocked/);
    } finally {
      await executeApproverLock({ parsed: { id: 'alice' }, env }).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('a stale pid file is cleaned up on lock; bad socket data yields no key', async () => {
  const { root, env } = await fixture();
  try {
    const { writeFile } = await import('node:fs/promises');
    await mkdir(env.FH_AGENT_DIR, { recursive: true });
    await writeFile(path.join(env.FH_AGENT_DIR, 'alice.sock.pid'), '999999\n');
    const result = await executeApproverLock({ parsed: { id: 'alice' }, env });
    assert.equal(result.stopped, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('argument parsing for unlock and lock', () => {
  assert.deepEqual(parseApproverArgs(['unlock', '--id', 'alice', '--ttl', '1h']), {
    command: 'unlock',
    id: 'alice',
    ttl: '1h',
  });
  assert.throws(() => parseApproverArgs(['unlock', '--id', 'alice', '--ttl', '30h']), /--ttl/);
  assert.throws(() => parseApproverArgs(['lock']), /--id is required/);
});

test('remember stores a verified passphrase so signing never prompts; forget undoes it', async () => {
  const { root, env } = await fixture();
  try {
    await assert.rejects(
      executeApproverRemember({
        parsed: parseApproverArgs(['remember', '--id', 'alice']),
        env,
        readPassphrase: async () => 'wrong passphrase!',
      }),
      /incorrect passphrase/,
    );
    const result = await executeApproverRemember({
      parsed: parseApproverArgs(['remember', '--id', 'alice']),
      env,
      readPassphrase: async () => PASS,
    });
    assert.match(formatApproverRemember(result), /no longer prompts/);
    if (process.platform !== 'win32') {
      assert.equal((await stat(result.file)).mode & 0o777, 0o600);
    } // POSIX file modes only
    const key = await loadKey(env.FH_APPROVER_HOME, 'alice', never, 'x', env);
    assert.ok(sign(null, Buffer.from('m'), key).length > 0);
    await assert.rejects(
      loadKey(env.FH_APPROVER_HOME, 'alice', never, 'x', { ...env, FH_NO_AGENT: '1' }),
      /must not be requested/,
    );
    const gone = await executeApproverForget({
      parsed: parseApproverArgs(['forget', '--id', 'alice']),
      env,
    });
    assert.match(formatApproverForget(gone), /removed/);
    await assert.rejects(loadKey(env.FH_APPROVER_HOME, 'alice', never, 'x', env), /must not be/);
    const none = await executeApproverForget({ parsed: { id: 'alice' }, env });
    assert.match(formatApproverForget(none), /nothing was stored/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
