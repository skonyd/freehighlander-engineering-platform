import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createRepoContextPort,
  parseRepoAccessPolicy,
  repoAccessFor,
  DEFAULT_REPO_ACCESS,
} from '../lib/fh-repo-context.mjs';

const git = (repo, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', repo, ...args],
    { encoding: 'utf8' },
  );

function fixture() {
  const repo = mkdtempSync(path.join(tmpdir(), 'fh-repo-context-'));
  git(repo, 'init', '-q');
  const put = (file, content) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  };
  put('src/a.ts', 'export const a = 1;\n');
  put('src/b.ts', 'export const b = 2;\n');
  put('src/big.ts', 'x'.repeat(2000));
  put('src/bin.dat', Buffer.from([1, 2, 0, 3]));
  put('src/leak.ts', `const k = '${'ghp_'}${'A'.repeat(36)}';\n`);
  put('.env', 'TOKEN=abc\n');
  put('keys/server.pem', 'pem\n');
  put('.freehighlander/commands.yaml', 'x: 1\n');
  put('node_modules/dep/index.js', 'dep\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

const policy = { ...DEFAULT_REPO_ACCESS, limits: { maxFiles: 10, maxFileBytes: 1000 } };

test('reads committed HEAD files, expands directories and reports what it left out', async () => {
  const repo = fixture();
  try {
    writeFileSync(path.join(repo, 'src/a.ts'), 'UNCOMMITTED EDIT\n');
    const port = createRepoContextPort({ repo, policy });
    const result = await port.read({
      paths: ['src/', '.env', 'keys/server.pem', '.freehighlander/commands.yaml', 'nope.ts'],
      maxBytes: 100_000,
    });
    assert.match(result.revision, /^[0-9a-f]{40}$/);
    assert.deepEqual(
      result.files.map((file) => file.path),
      ['src/a.ts', 'src/b.ts'],
    );
    assert.equal(
      result.files[0].content,
      'export const a = 1;\n',
      'committed content, not the working tree',
    );
    assert.match(result.files[0].sha256, /^[0-9a-f]{64}$/);
    const reasons = Object.fromEntries(result.omitted.map((o) => [o.path, o.reason]));
    assert.equal(reasons['src/bin.dat'], 'binary');
    assert.equal(reasons['src/big.ts'], 'too_large');
    assert.equal(reasons['src/leak.ts'], 'secret_pattern');
    assert.equal(reasons['.env'], 'denied_path');
    assert.equal(reasons['keys/server.pem'], 'denied_path');
    assert.equal(reasons['.freehighlander/commands.yaml'], 'denied_path');
    assert.equal(reasons['nope.ts'], 'not_found');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the total byte budget and file count cap stop the snapshot', async () => {
  const repo = fixture();
  try {
    const port = createRepoContextPort({ repo, policy });
    const tight = await port.read({ paths: ['src/a.ts', 'src/b.ts'], maxBytes: 25 });
    assert.deepEqual(
      tight.files.map((f) => f.path),
      ['src/a.ts'],
    );
    assert.deepEqual(tight.omitted, [{ path: 'src/b.ts', reason: 'budget' }]);

    const few = createRepoContextPort({
      repo,
      policy: { ...policy, limits: { ...policy.limits, maxFiles: 1 } },
    });
    const capped = await few.read({ paths: ['src/a.ts', 'src/b.ts'], maxBytes: 100_000 });
    assert.equal(capped.files.length, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the operator policy file is validated and defaults to sharing nothing', () => {
  const parsed = parseRepoAccessPolicy(`
schema_version: 1
default: { mode: none }
providers:
  claude-code: { mode: snapshot }
limits: { maxFiles: 5 }
deny: [secrets.json]
`);
  const access = repoAccessFor(parsed);
  assert.equal(access('claude-code'), 'snapshot');
  assert.equal(access('anything-else'), 'none');
  assert.equal(parsed.limits.maxFiles, 5);
  assert.equal(parsed.limits.maxFileBytes, 65536);
  assert.ok(
    parsed.deny.includes('secrets.json') && parsed.deny.includes('.git/'),
    'built-in denies stay',
  );

  assert.throws(() => parseRepoAccessPolicy('schema_version: 2'), /schema_version/);
  assert.throws(
    () => parseRepoAccessPolicy('schema_version: 1\ndefault: { mode: write }'),
    /none\|snapshot/,
  );
  assert.throws(
    () => parseRepoAccessPolicy('schema_version: 1\nlimits: { bogus: 1 }'),
    /unknown limit/,
  );
  assert.equal(repoAccessFor(DEFAULT_REPO_ACCESS)('claude-code'), 'none');
});
