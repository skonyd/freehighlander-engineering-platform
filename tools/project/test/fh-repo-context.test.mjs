import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

const policy = {
  ...DEFAULT_REPO_ACCESS,
  limits: {
    ...DEFAULT_REPO_ACCESS.limits,
    maxFiles: 10,
    maxFileBytes: 1000,
    workspaceMaxFileBytes: 1000,
  },
};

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

test('the read-only export has the filtered tree only, no .git, and is removed on release', async () => {
  const repo = fixture();
  try {
    writeFileSync(path.join(repo, 'src/a.ts'), 'UNCOMMITTED\n');
    const port = createRepoContextPort({ repo, policy });
    const exported = await port.openReadOnlyWorkspace();
    try {
      assert.match(exported.revision, /^[0-9a-f]{40}$/);
      assert.match(exported.treeHash, /^[0-9a-f]{64}$/);
      assert.ok(existsSync(path.join(exported.dir, 'src/a.ts')));
      assert.equal(
        (await import('node:fs')).readFileSync(path.join(exported.dir, 'src/a.ts'), 'utf8'),
        'export const a = 1;\n',
        'committed content',
      );
      for (const left of [
        '.git',
        '.env',
        'keys/server.pem',
        '.freehighlander',
        'node_modules',
        'src/big.ts',
        'src/bin.dat',
        'src/leak.ts',
      ]) {
        assert.equal(
          existsSync(path.join(exported.dir, left)),
          false,
          `${left} must not be exported`,
        );
      }
      assert.equal(exported.files, 2);
      assert.ok(exported.omitted >= 6);
      if (process.platform !== 'win32') {
        assert.equal(statSync(path.join(exported.dir, 'src/a.ts')).mode & 0o222, 0, 'read-only');
      }
      const again = await port.openReadOnlyWorkspace();
      assert.equal(again.treeHash, exported.treeHash, 'same revision, same tree hash');
      await again.release();
    } finally {
      await exported.release();
    }
    assert.equal(existsSync(exported.dir), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('worktree-read is an accepted operator mode', () => {
  const parsed = parseRepoAccessPolicy(
    'schema_version: 1\nproviders:\n  claude-code: { mode: worktree-read }\nlimits: { workspaceMaxFiles: 3 }\n',
  );
  assert.equal(repoAccessFor(parsed)('claude-code'), 'worktree-read');
  assert.equal(parsed.limits.workspaceMaxFiles, 3);
});

test('the writable export collects only real edits and refuses deletions, symlinks, secrets and protected paths', async () => {
  const repo = fixture();
  try {
    const port = createRepoContextPort({ repo, policy });
    const edit = async (change) => {
      const work = await port.openWritableWorkspace();
      try {
        assert.ok(existsSync(path.join(work.dir, 'src/a.ts')));
        assert.equal(
          statSync(path.join(work.dir, 'src/a.ts')).mode & 0o200
            ? true
            : process.platform === 'win32',
          true,
          'writable',
        );
        await change(work.dir);
        return await work.collectChanges();
      } finally {
        await work.release();
      }
    };
    const ok = JSON.parse(
      await edit(async (dir) => {
        writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
        mkdirSync(path.join(dir, 'src/new'), { recursive: true });
        writeFileSync(path.join(dir, 'src/new/b.ts'), 'export const b = 1;\n');
      }),
    );
    assert.deepEqual(
      ok.files.map((f) => f.path),
      ['src/a.ts', 'src/new/b.ts'],
    );
    assert.equal(ok.files[0].content, 'export const a = 2;\n');
    await assert.rejects(
      edit(async () => undefined),
      /no files were added or changed/,
    );
    await assert.rejects(
      edit(async (dir) => rmSync(path.join(dir, 'src/a.ts'))),
      /deleting files is not supported/,
    );
    await assert.rejects(
      edit(async (dir) => writeFileSync(path.join(dir, '.env'), 'X=1\n')),
      /protected path/,
    );
    await assert.rejects(
      edit(async (dir) => writeFileSync(path.join(dir, 'src/big.ts'), 'x')),
      /protected path/,
      'a path the export left out (too large/secret) cannot be recreated',
    );
    await assert.rejects(
      edit(async (dir) => {
        mkdirSync(path.join(dir, '.git'));
        writeFileSync(path.join(dir, '.git/config'), 'x');
      }),
      /protected path/,
    );
    await assert.rejects(
      edit(async (dir) =>
        writeFileSync(
          path.join(dir, 'src/s.ts'),
          `const k = "${['-----BEGIN', 'PRIVATE KEY-----'].join(' ')}";
`,
        ),
      ),
      /secret/,
    );
    await assert.rejects(
      edit(async (dir) => writeFileSync(path.join(dir, 'src/bin.dat2'), Buffer.from([0, 1, 2]))),
      /binary/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
