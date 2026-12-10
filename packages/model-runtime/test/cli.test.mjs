import assert from 'node:assert/strict';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CliProviderAdapter } from '../dist/index.js';

async function fake(script) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fake-cli-'));
  const file = path.join(dir, 'faketool');
  await writeFile(file, `#!/usr/bin/env node\n${script}`);
  await chmod(file, 0o755);
  return { dir, env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, SECRET: 'leak' } };
}

const request = { logicalRole: 'r', input: 'hello', model: 'm1', timeoutMs: 5000 };

test('rejects executables with a path', () => {
  assert.throws(() => new CliProviderAdapter('x', { executable: '/bin/sh' }), /bare name/);
});

test('sends the prompt on stdin, passes the model flag, and hides unlisted env', async () => {
  const { env } = await fake(
    `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify({s,a:process.argv.slice(2),secret:process.env.SECRET??null,cwdEmpty:require('fs').readdirSync('.').length===0})));`,
  );
  const adapter = new CliProviderAdapter('t', {
    executable: 'faketool',
    args: ['-p'],
    modelFlag: '--model',
    envAllowlist: ['PATH', 'HOME'],
    env,
  });
  const out = JSON.parse((await adapter.invoke(request)).output);
  assert.equal(out.s, 'hello');
  assert.deepEqual(out.a, ['-p', '--model', 'm1']);
  assert.equal(out.secret, null);
  assert.equal(out.cwdEmpty, true);
  assert.equal((await adapter.health()).available, true);
});

test('reads the answer from the output file when configured', async () => {
  const { env } = await fake(
    `const a=process.argv;require('fs').writeFileSync(a[a.indexOf('-o')+1],'from file');console.log('noise');`,
  );
  const adapter = new CliProviderAdapter('t', {
    executable: 'faketool',
    outputFileFlag: '-o',
    env,
  });
  assert.equal((await adapter.invoke(request)).output, 'from file');
});

test('classifies failures', async () => {
  const cases = [
    ['OAuth session expired', 'auth_unavailable'],
    ['usage limit reached', 'quota_exhausted'],
    ['429 too many requests', 'rate_limited'],
    ['boom', 'provider_unavailable'],
  ];
  for (const [message, kind] of cases) {
    const { env } = await fake(`console.error(${JSON.stringify(message)});process.exit(1);`);
    await assert.rejects(
      new CliProviderAdapter('t', { executable: 'faketool', env }).invoke(request),
      {
        kind,
      },
    );
  }
});

test('timeout, empty output, missing binary', async () => {
  const slow = await fake('setTimeout(()=>{},60000);');
  await assert.rejects(
    new CliProviderAdapter('t', { executable: 'faketool', env: slow.env }).invoke({
      ...request,
      timeoutMs: 200,
    }),
    { kind: 'transport_failure' },
  );
  const empty = await fake('');
  await assert.rejects(
    new CliProviderAdapter('t', { executable: 'faketool', env: empty.env }).invoke(request),
    { kind: 'malformed_output' },
  );
  const big = await fake(`console.log('x'.repeat(5000));`);
  await assert.rejects(
    new CliProviderAdapter('t', {
      executable: 'faketool',
      env: big.env,
      maxOutputBytes: 100,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
  const missing = new CliProviderAdapter('t', {
    executable: 'definitely-not-installed',
    env: { PATH: '/nonexistent' },
  });
  await assert.rejects(missing.invoke(request), { kind: 'provider_unavailable' });
  assert.equal((await missing.health()).available, false);
  await assert.rejects(missing.invoke({ ...request, input: '' }), { kind: 'malformed_output' });
});
