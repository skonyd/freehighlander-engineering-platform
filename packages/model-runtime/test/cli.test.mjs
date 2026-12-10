import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CliProviderAdapter } from '../dist/index.js';

async function fake(script) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fake-cli-'));
  // A plain Node script: runs on every OS because the adapter starts `node <script>` (no shebang,
  // no .cmd shim, no exec bit needed). HOME carries the directory so the adapter can find it.
  await writeFile(path.join(dir, 'faketool.cjs'), script, 'utf8');
  return {
    dir,
    env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, HOME: dir, SECRET: 'leak' },
  };
}

/** Stands in for the `faketool` executable by running its script through `node`. */
class FakeAdapter extends CliProviderAdapter {
  constructor(id, options) {
    if (options.executable !== 'faketool') return super(id, options);
    const script = path.join(options.env.HOME, 'faketool.cjs');
    const lead = (args) => [script, ...(args ?? [])];
    super(id, {
      ...options,
      executable: 'node',
      args: lead(options.args),
      ...(options.worktreeReadArgs ? { worktreeReadArgs: lead(options.worktreeReadArgs) } : {}),
      ...(options.worktreeWriteArgs ? { worktreeWriteArgs: lead(options.worktreeWriteArgs) } : {}),
    });
  }
}

const request = { logicalRole: 'r', input: 'hello', model: 'm1', timeoutMs: 5000 };

test('rejects executables with a path', () => {
  assert.throws(() => new CliProviderAdapter('x', { executable: '/bin/sh' }), /bare name/);
});

test('sends the prompt on stdin, passes the model flag, and hides unlisted env', async () => {
  const { env } = await fake(
    `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify({s,a:process.argv.slice(2),secret:process.env.SECRET??null,cwdEmpty:require('fs').readdirSync('.').length===0})));`,
  );
  const adapter = new FakeAdapter('t', {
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
  const adapter = new FakeAdapter('t', {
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
    await assert.rejects(new FakeAdapter('t', { executable: 'faketool', env }).invoke(request), {
      kind,
    });
  }
});

test('timeout, empty output, missing binary', async () => {
  const slow = await fake('setTimeout(()=>{},60000);');
  await assert.rejects(
    new FakeAdapter('t', { executable: 'faketool', env: slow.env }).invoke({
      ...request,
      timeoutMs: 200,
    }),
    { kind: 'transport_failure' },
  );
  const empty = await fake('');
  await assert.rejects(
    new FakeAdapter('t', { executable: 'faketool', env: empty.env }).invoke(request),
    { kind: 'malformed_output' },
  );
  const big = await fake(`console.log('x'.repeat(5000));`);
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      env: big.env,
      maxOutputBytes: 100,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
  const missing = new FakeAdapter('t', {
    executable: 'definitely-not-installed',
    env: { PATH: '/nonexistent' },
  });
  await assert.rejects(missing.invoke(request), { kind: 'provider_unavailable' });
  assert.equal((await missing.health()).available, false);
  await assert.rejects(missing.invoke({ ...request, input: '' }), { kind: 'malformed_output' });
});

test('claude-json: answer and real usage (cache counted as input) are read from stdout', async () => {
  const { env } = await fake(
    `console.log(JSON.stringify({result:'hi',usage:{input_tokens:2,cache_creation_input_tokens:10,cache_read_input_tokens:8,output_tokens:5}}));`,
  );
  const response = await new FakeAdapter('t', {
    executable: 'faketool',
    format: 'claude-json',
    env,
  }).invoke(request);
  assert.equal(response.output, 'hi');
  assert.deepEqual(response.usage, {
    inputTokens: 20,
    cachedInputTokens: 8,
    outputTokens: 5,
    totalTokens: 25,
  });
  const bare = await fake(`console.log(JSON.stringify({result:'x'}));`);
  const noUsage = await new FakeAdapter('t', {
    executable: 'faketool',
    format: 'claude-json',
    env: bare.env,
  }).invoke(request);
  assert.equal(noUsage.usage.totalTokens, 0);
  const bad = await fake(`console.log('not json');`);
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      format: 'claude-json',
      env: bad.env,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
  const notText = await fake(`console.log(JSON.stringify({result:5}));`);
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      format: 'claude-json',
      env: notText.env,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
});

test('codex-jsonl: usage from turn.completed, answer from the output file, noise lines ignored', async () => {
  const { env } = await fake(
    `const a=process.argv;require('fs').writeFileSync(a[a.indexOf('-o')+1],'answer');console.log('banner');console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:90,output_tokens:4,reasoning_output_tokens:1}}));`,
  );
  const response = await new FakeAdapter('t', {
    executable: 'faketool',
    format: 'codex-jsonl',
    outputFileFlag: '-o',
    env,
  }).invoke(request);
  assert.equal(response.output, 'answer');
  assert.deepEqual(response.usage, {
    inputTokens: 100,
    cachedInputTokens: 90,
    outputTokens: 5,
    totalTokens: 105,
  });
  const none = await fake(
    `const a=process.argv;require('fs').writeFileSync(a[a.indexOf('-o')+1],'answer');console.log(JSON.stringify({type:'other'}));`,
  );
  const noUsage = await new FakeAdapter('t', {
    executable: 'faketool',
    format: 'codex-jsonl',
    outputFileFlag: '-o',
    env: none.env,
  }).invoke(request);
  assert.equal(noUsage.usage, undefined);
});

test('agy-stream-json: prompt is wrapped as NDJSON on stdin; result event gives answer and usage', async () => {
  const { env } = await fake(
    `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const m=JSON.parse(s.trim());console.log('banner');console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:m.message.content+'!',usage:{input_tokens:10,cache_read_tokens:5,output_tokens:2,thinking_tokens:1}}}));});`,
  );
  const response = await new FakeAdapter('t', {
    executable: 'faketool',
    format: 'agy-stream-json',
    env,
  }).invoke(request);
  assert.equal(response.output, 'hello!');
  assert.deepEqual(response.usage, {
    inputTokens: 15,
    cachedInputTokens: 5,
    outputTokens: 3,
    totalTokens: 18,
  });
  const failed = await fake(
    `console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'authentication required'}}));`,
  );
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      format: 'agy-stream-json',
      env: failed.env,
    }).invoke(request),
    { kind: 'auth_unavailable' },
  );
  const none = await fake(`console.log(JSON.stringify({event:'init'}));`);
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      format: 'agy-stream-json',
      env: none.env,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
  const bare = await fake(
    `console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:5}}));console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'x'}}));`,
  );
  await assert.rejects(
    new FakeAdapter('t', {
      executable: 'faketool',
      format: 'agy-stream-json',
      env: bare.env,
    }).invoke(request),
    { kind: 'malformed_output' },
  );
});

test('a read-only workspace swaps in the registered profile and becomes the tool cwd', async () => {
  const { env } = await fake(
    `console.log(JSON.stringify({a:process.argv.slice(2),cwd:process.cwd()}));`,
  );
  const workspace = await mkdtemp(path.join(tmpdir(), 'fake-ws-'));
  const adapter = new FakeAdapter('t', {
    executable: 'faketool',
    args: ['--normal'],
    worktreeReadArgs: ['--read-only-profile'],
    env,
  });
  const out = JSON.parse(
    (await adapter.invoke({ ...request, readOnlyWorkspace: workspace })).output,
  );
  assert.deepEqual(out.a, ['--read-only-profile']);
  assert.equal(
    out.cwd.toLowerCase(),
    (await import('node:fs')).realpathSync(workspace).toLowerCase(),
  );
  const plain = JSON.parse((await adapter.invoke(request)).output);
  assert.deepEqual(plain.a, ['--normal']);
});

test('a provider without a read-only profile refuses a workspace instead of ignoring it', async () => {
  const { env } = await fake(`console.log('x');`);
  const adapter = new FakeAdapter('t', { executable: 'faketool', args: ['-p'], env });
  await assert.rejects(
    adapter.invoke({ ...request, readOnlyWorkspace: tmpdir() }),
    /no worktree_read_args/,
  );
});

test('a writable workspace uses the write profile and cwd; a provider without one refuses; two workspaces are refused', async () => {
  const { env } = await fake(
    `console.log(JSON.stringify({a:process.argv.slice(2),cwd:process.cwd()}));`,
  );
  const workspace = await mkdtemp(path.join(tmpdir(), 'fake-ww-'));
  const adapter = new FakeAdapter('t', {
    executable: 'faketool',
    args: ['--normal'],
    worktreeReadArgs: ['--read'],
    worktreeWriteArgs: ['--write-profile'],
    env,
  });
  const out = JSON.parse(
    (await adapter.invoke({ ...request, writableWorkspace: workspace })).output,
  );
  assert.deepEqual(out.a, ['--write-profile']);
  assert.equal(
    out.cwd.toLowerCase(),
    (await import('node:fs')).realpathSync(workspace).toLowerCase(),
  );
  await assert.rejects(
    adapter.invoke({ ...request, writableWorkspace: workspace, readOnlyWorkspace: workspace }),
    /one workspace/,
  );
  const readOnly = new FakeAdapter('t', {
    executable: 'faketool',
    worktreeReadArgs: ['--read'],
    env,
  });
  await assert.rejects(
    readOnly.invoke({ ...request, writableWorkspace: workspace }),
    /no worktree_write_args/,
  );
});
