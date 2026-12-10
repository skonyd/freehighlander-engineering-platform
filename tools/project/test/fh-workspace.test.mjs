import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CHANGE_BUDGET,
  createLocalWorkspacePort,
  formatWorkspaceHint,
  loadCommandRegistry,
} from '../lib/fh-workspace.mjs';
import { executeFhRun, formatRunSummary, parseFhRunArgs } from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...args], {
    cwd,
    encoding: 'utf8',
  });

/** Platform root (policies) + a separate target repository the workflow works on. */
async function fixture({ registry } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'fh-workspace-'));
  const root = path.join(base, 'platform');
  const target = path.join(base, 'target');
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  for (const file of ['data-policy.yaml', 'sandbox-policy.yaml']) {
    await cp(path.join(repo, '.freehighlander', file), path.join(root, '.freehighlander', file));
  }
  await writeFile(
    path.join(root, '.freehighlander', 'commands.yaml'),
    registry ??
      `schema_version: 1
commands:
  check: { executable: git, args: [status, --short] }
  fails: { executable: git, args: [rev-parse, --verify, definitely-not-a-ref] }
inherited_env: [PATH]
change_budget:
  forbiddenPathPrefixes: [.git/, .github/, secrets/]
  maxChangedFiles: 2
  maxAddedLines: 50
`,
  );
  await mkdir(target, { recursive: true });
  git(target, 'init', '-q', '-b', 'main');
  git(target, 'config', 'core.autocrlf', 'false'); // tests compare exact bytes
  await writeFile(path.join(target, 'README.md'), 'hello\n');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'init');
  return { base, root, target };
}

async function cleanup({ base, target }) {
  try {
    for (const line of git(target, 'worktree', 'list', '--porcelain').split('\n')) {
      if (line.startsWith('worktree ') && !line.endsWith(target)) {
        git(target, 'worktree', 'remove', '--force', line.slice(9));
      }
    }
  } catch {
    // best effort
  }
  await rm(base, { recursive: true, force: true });
}

const portFor = async ({ root, target }) =>
  createLocalWorkspacePort({
    root,
    repoPath: target,
    registry: await loadCommandRegistry(path.join(root, '.freehighlander', 'commands.yaml')),
  });

test('the pipeline example edits an isolated worktree and leaves the target checkout untouched', async () => {
  const env = await fixture();
  try {
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'code-change-pipeline.yaml'),
      '--task',
      'Add a health note',
      '--repo',
      env.target,
    ]);
    const outcome = await executeFhRun({ parsed, root: env.root, env: {} });
    assert.equal(outcome.result.status, 'HUMAN_REQUIRED');
    const states = Object.fromEntries(outcome.result.nodes.map((n) => [n.nodeId, n.state]));
    assert.deepEqual(
      [states.apply, states.check, states.diff, states.review, states.approve],
      ['PASSED', 'PASSED', 'PASSED', 'PASSED', 'HUMAN_REQUIRED'],
    );

    const workspace = outcome.result.state.workspace;
    assert.equal(
      await readFile(path.join(workspace.workspacePath, 'docs', 'health.txt'), 'utf8'),
      'ok\n',
    );
    await assert.rejects(
      stat(path.join(env.target, 'docs', 'health.txt')),
      /ENOENT/,
      'target checkout untouched',
    );
    assert.equal(git(env.target, 'status', '--short').trim(), '');
    assert.match(outcome.result.state.outputs.diff, /docs\/health\.txt \(\+1\/-0\)/);
    assert.match(formatRunSummary(outcome), /workspace: .*ws-.*review: git -C/);
    assert.equal(formatWorkspaceHint({}), undefined);
  } finally {
    await cleanup(env);
  }
});

test('the port enforces scope, sandbox and the change budget', async () => {
  const env = await fixture();
  try {
    const port = await portFor(env);
    await port.ensure('run-aaaa1111');
    await assert.rejects(
      port.applyChanges([{ path: '.github/workflows/x.yml', content: 'x' }]),
      /outside the allowed change scope/,
    );
    await assert.rejects(
      port.applyChanges([{ path: 'secrets', content: 'x' }]),
      /outside the allowed change scope/,
    );
    await assert.rejects(port.applyChanges([{ path: '../escape.txt', content: 'x' }]), /./);

    const receipts = await port.applyChanges([
      { path: 'src/a.txt', content: 'a\n' },
      { path: 'src/b.txt', content: 'b\n' },
      { path: 'src/c.txt', content: 'c\n' },
    ]);
    assert.equal(receipts.length, 3);
    const diff = await port.diff();
    assert.deepEqual(
      diff.budgetViolations,
      ['CHANGED_FILE_LIMIT'],
      'three files exceed the limit of two',
    );
    assert.equal(diff.manifest.length, 3);
    assert.match(diff.diffHash, /^[0-9a-f]{64}$/);
  } finally {
    await cleanup(env);
  }
});

test('registered commands run without a shell; failures keep a redacted log; unknown ids are denied', async () => {
  const env = await fixture();
  try {
    const port = await portFor(env);
    await port.ensure('run-bbbb2222');
    await port.applyChanges([{ path: 'src/x.txt', content: 'x\n' }]);
    const ok = await port.runCommand('check', 20_000);
    assert.equal(ok.exitCode, 0);
    assert.match(ok.outputTail, /src\//);

    const failed = await port.runCommand('fails', 20_000);
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.timedOut, false);
    assert.match(failed.outputTail, /definitely-not-a-ref|fatal/);

    await assert.rejects(port.runCommand('rm-everything', 20_000), /not registered/);
  } finally {
    await cleanup(env);
  }
});

test('a halted workspace run re-attaches the same worktree on ensure()', async () => {
  const env = await fixture();
  try {
    const first = await portFor(env);
    const reference = await first.ensure('run-cccc3333');
    await first.applyChanges([{ path: 'src/keep.txt', content: 'kept\n' }]);

    const second = await portFor(env);
    const again = await second.ensure('run-cccc3333', JSON.parse(JSON.stringify(reference)));
    assert.equal(again.workspacePath, reference.workspacePath);
    assert.equal((await second.diff()).manifest[0].path, 'src/keep.txt');
  } finally {
    await cleanup(env);
  }
});

test('the command registry is validated and a missing file means no commands', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-registry-'));
  try {
    const load = async (content) => {
      const file = path.join(dir, `r-${Math.random().toString(36).slice(2)}.yaml`);
      await writeFile(file, content);
      return loadCommandRegistry(file);
    };
    const missing = await loadCommandRegistry(path.join(dir, 'nope.yaml'));
    assert.deepEqual(missing.commands, []);
    assert.deepEqual(missing.changeBudget, { ...DEFAULT_CHANGE_BUDGET });

    const good = await load(
      'schema_version: 1\ncommands:\n  t: { executable: npm, args: [test] }\ninherited_env: [PATH, HOME]\nchange_budget: { maxChangedFiles: 3 }\n',
    );
    assert.deepEqual(good.commands, [{ id: 't', executable: 'npm', args: ['test'] }]);
    assert.equal(good.changeBudget.maxChangedFiles, 3);
    assert.equal(good.changeBudget.maxAddedLines, 2000);

    await assert.rejects(load('schema_version: 2\n'), /schema_version: 1/);
    await assert.rejects(load('- nope'), /schema_version: 1/);
    await assert.rejects(
      load('schema_version: 1\ncommands:\n  Bad_Id: { executable: ls }\n'),
      /id "Bad_Id" is invalid/,
    );
    await assert.rejects(
      load('schema_version: 1\ncommands:\n  ok: { executable: /bin/sh }\n'),
      /bare executable name/,
    );
    await assert.rejects(
      load('schema_version: 1\ncommands:\n  ok: { executable: "sh -c rm" }\n'),
      /bare executable name/,
    );
    await assert.rejects(
      load('schema_version: 1\ncommands:\n  ok: { executable: ls, args: [1] }\n'),
      /array of strings/,
    );
    await assert.rejects(
      load('schema_version: 1\ninherited_env: ["BAD KEY"]\n'),
      /environment variable names/,
    );
    await assert.rejects(
      load('schema_version: 1\nchange_budget: { forbiddenPathPrefixes: [1] }\n'),
      /array of strings/,
    );
    await assert.rejects(load('a: [unclosed'), /unreadable/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a symlink committed in the target repository cannot redirect writes outside the worktree', async () => {
  const { symlink } = await import('node:fs/promises');
  const env = await fixture();
  const outside = await mkdtemp(path.join(tmpdir(), 'fh-outside-'));
  try {
    try {
      await symlink(outside, path.join(env.target, 'linked'));
    } catch (error) {
      if (error.code === 'EPERM') return; // symlinks need a privilege on Windows
      throw error;
    }
    git(env.target, 'add', '-A');
    git(env.target, 'commit', '-q', '-m', 'add link');
    const port = await portFor(env);
    await port.ensure('run-dddd4444');
    await assert.rejects(
      port.applyChanges([{ path: 'linked/evil.txt', content: 'pwned' }]),
      /link|outside|ENOTDIR|resolve/i,
    );
    await assert.rejects(
      stat(path.join(outside, 'evil.txt')),
      /ENOENT/,
      'nothing was written outside',
    );
    await assert.rejects(
      port.applyChanges([{ path: 'linked/deeper/evil.txt', content: 'pwned' }]),
      /./,
    );
    await assert.rejects(stat(path.join(outside, 'deeper')), /ENOENT/);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await cleanup(env);
  }
});

test('creating files in new nested directories works and a file in the way is refused', async () => {
  const env = await fixture();
  try {
    const port = await portFor(env);
    await port.ensure('run-eeee5555');
    await port.applyChanges([{ path: 'src/deep/er/file.txt', content: 'x\n' }]);
    assert.equal((await port.diff()).manifest[0].path, 'src/deep/er/file.txt');
    await assert.rejects(
      port.applyChanges([{ path: 'README.md/child.txt', content: 'x' }]),
      /link or file|ENOTDIR/,
    );
  } finally {
    await cleanup(env);
  }
});

async function activateGitWrite(file) {
  const { AuthorityCapabilityStateStore } =
    await import('../../../packages/persistence/dist/index.js');
  const store = new AuthorityCapabilityStateStore(file);
  const current = store.read();
  const write = store.write(current.generation, {
    schemaVersion: 1,
    requestedCapabilities: ['GIT_WRITE'],
    activeCapabilities: ['GIT_WRITE'],
  });
  assert.equal(write.status, 'WRITTEN');
}

const REGISTRY_WITH_AUTHOR = `schema_version: 1
commands:
  check: { executable: git, args: [status, --short] }
inherited_env: [PATH]
git_author: { name: "Pilot Bot", email: "bot@example.com" }
change_budget:
  forbiddenPathPrefixes: [.git/]
`;

test('commit is denied by default and works only when GIT_WRITE is active; it never pushes or touches the checkout', async () => {
  const env = await fixture({ registry: REGISTRY_WITH_AUTHOR });
  try {
    const stateFile = path.join(env.base, 'authority.json');
    const registry = await loadCommandRegistry(
      path.join(env.root, '.freehighlander', 'commands.yaml'),
    );
    const mk = () =>
      createLocalWorkspacePort({
        root: env.root,
        repoPath: env.target,
        registry,
        env: { FREEHIGHLANDER_AUTHORITY_STATE: stateFile },
      });
    const port = await mk();
    await port.ensure('run-ffff6666-aaaa');
    await port.applyChanges([{ path: 'src/feature.txt', content: 'feature\n' }]);

    await assert.rejects(
      port.commit({ message: 'Add feature', branchPrefix: 'fh/run' }),
      /GIT_WRITE is not permitted \(capability is not active\)/,
    );

    await activateGitWrite(stateFile);
    const result = await port.commit({ message: 'Add feature', branchPrefix: 'fh/run' });
    assert.equal(result.branch, 'fh/run/run-ffff');
    assert.deepEqual(result.paths, ['src/feature.txt']);
    assert.match(result.headRevision, /^[0-9a-f]{40}$/);

    // the commit lives on a new local branch of the target repository; its checkout is untouched
    assert.match(git(env.target, 'branch', '--list', 'fh/run/*'), /fh\/run\/run-ffff/);
    assert.equal(git(env.target, 'rev-parse', result.branch).trim(), result.headRevision);
    assert.equal(
      git(env.target, 'log', '-1', '--format=%an <%ae>|%s', result.branch).trim(),
      'Pilot Bot <bot@example.com>|Add feature',
    );
    assert.equal(git(env.target, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
    assert.equal(git(env.target, 'status', '--short').trim(), '');
    await assert.rejects(stat(path.join(env.target, 'src', 'feature.txt')), /ENOENT/);
    assert.equal(git(env.target, 'remote').trim(), '', 'no remote is configured or pushed to');
  } finally {
    await cleanup(env);
  }
});

test('commit needs git_author and a non-empty change; registry validates git_author', async () => {
  const env = await fixture();
  try {
    const stateFile = path.join(env.base, 'authority.json');
    await activateGitWrite(stateFile);
    const noAuthor = await createLocalWorkspacePort({
      root: env.root,
      repoPath: env.target,
      registry: await loadCommandRegistry(path.join(env.root, '.freehighlander', 'commands.yaml')),
      env: { FREEHIGHLANDER_AUTHORITY_STATE: stateFile },
    });
    const reference = await noAuthor.ensure('run-gggg7777-bbbb');
    await assert.rejects(
      noAuthor.commit({ message: 'x y z', branchPrefix: 'fh/run' }),
      /git_author is not configured/,
    );

    const withAuthor = await createLocalWorkspacePort({
      root: env.root,
      repoPath: env.target,
      registry: {
        ...(await loadCommandRegistry(path.join(env.root, '.freehighlander', 'commands.yaml'))),
        gitAuthor: { name: 'A', email: 'a@b.c' },
      },
      env: { FREEHIGHLANDER_AUTHORITY_STATE: stateFile },
    });
    await withAuthor.ensure('run-gggg7777-bbbb', JSON.parse(JSON.stringify(reference)));
    await assert.rejects(
      withAuthor.commit({ message: 'x y z', branchPrefix: 'fh/run' }),
      /nothing to commit/,
    );

    const dir = await mkdtemp(path.join(tmpdir(), 'fh-author-'));
    try {
      const load = async (author) => {
        const file = path.join(dir, `r-${Math.random().toString(36).slice(2)}.yaml`);
        await writeFile(file, `schema_version: 1\n${author}`);
        return loadCommandRegistry(file);
      };
      assert.deepEqual((await load('git_author: { name: " Bot ", email: "b@x.io" }')).gitAuthor, {
        name: 'Bot',
        email: 'b@x.io',
      });
      await assert.rejects(load('git_author: { name: "", email: "b@x.io" }'), /name must be/);
      await assert.rejects(
        load('git_author: { name: "Bot", email: "nope" }'),
        /email must look like/,
      );
      await assert.rejects(load('git_author: { name: "Bo\\nt", email: "b@x.io" }'), /name must be/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    await cleanup(env);
  }
});

test('the commit example: denied by default after approval, committed once the capability is active', async () => {
  const { executeFhDecide, executeFhResume } = await import('../lib/fh-run.mjs');
  const { executeApproverInit, parseApproverArgs } = await import('../lib/fh-approver.mjs');
  const PASS = 'correct horse battery';
  const stateFile = (dir) => path.join(dir, 'authority.json');
  const runFlow = async (env, capabilityActive) => {
    const envVars = {
      FH_APPROVER_HOME: env.home,
      FREEHIGHLANDER_AUTHORITY_STATE: stateFile(env.base),
    };
    if (capabilityActive) await activateGitWrite(stateFile(env.base));
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'code-change-commit.yaml'),
      '--task',
      'Add a health note',
      '--repo',
      env.target,
    ]);
    const first = await executeFhRun({ parsed, root: env.root, env: envVars });
    const runId = first.result.runId;
    await executeFhDecide({
      parsed: parseFhRunArgs(['decide', runId, '--node', 'approve', '--approve', '--by', 'tester']),
      root: env.root,
      env: envVars,
      readPassphrase: async () => PASS,
    });
    return (
      await executeFhResume({
        parsed: parseFhRunArgs(['resume', runId]),
        root: env.root,
        env: envVars,
      })
    ).result;
  };
  const prepare = async () => {
    const env = await fixture({ registry: REGISTRY_WITH_AUTHOR });
    env.home = path.join(env.base, 'approvers');
    const queue = [PASS, PASS];
    await executeApproverInit({
      parsed: parseApproverArgs(['init', '--id', 'tester']),
      root: env.root,
      env: { FH_APPROVER_HOME: env.home },
      readPassphrase: async () => queue.shift(),
    });
    return env;
  };

  const denied = await prepare();
  try {
    const result = await runFlow(denied, false);
    assert.equal(result.status, 'FAILED');
    assert.match(
      result.nodes.find((n) => n.nodeId === 'commit').detail,
      /GIT_WRITE is not permitted/,
    );
    assert.equal(
      git(denied.target, 'branch', '--list', 'fh/run/*').trim(),
      '',
      'no branch without the capability',
    );
  } finally {
    await cleanup(denied);
  }

  const allowed = await prepare();
  try {
    const result = await runFlow(allowed, true);
    assert.equal(result.status, 'COMPLETED');
    assert.match(
      result.nodes.find((n) => n.nodeId === 'commit').detail,
      /committed 1 file\(s\) on branch fh\/run\//,
    );
    assert.match(git(allowed.target, 'branch', '--list', 'fh/run/*'), /fh\/run\//);
  } finally {
    await cleanup(allowed);
  }
});

test('reset restores tracked files and removes untracked ones but keeps ignored directories', async () => {
  const env = await fixture();
  try {
    await writeFile(path.join(env.target, '.gitignore'), 'node_modules/\n');
    git(env.target, 'add', '-A');
    git(env.target, 'commit', '-q', '-m', 'ignore');
    const port = await portFor(env);
    const { workspacePath } = await port.ensure('run-hhhh8888-cccc');
    await mkdir(path.join(workspacePath, 'node_modules', 'dep'), { recursive: true });
    await writeFile(path.join(workspacePath, 'node_modules', 'dep', 'index.js'), 'keep');
    await port.applyChanges([
      { path: 'README.md', content: 'changed\n' },
      { path: 'src/new.txt', content: 'new\n' },
    ]);
    assert.equal((await port.diff()).manifest.length, 2);
    await port.reset();
    assert.equal((await port.diff()).manifest.length, 0);
    assert.equal(await readFile(path.join(workspacePath, 'README.md'), 'utf8'), 'hello\n');
    await assert.rejects(stat(path.join(workspacePath, 'src', 'new.txt')), /ENOENT/);
    assert.equal(
      await readFile(path.join(workspacePath, 'node_modules', 'dep', 'index.js'), 'utf8'),
      'keep',
    );
  } finally {
    await cleanup(env);
  }
});

test('the refine-loop example verifies in the worktree and hands its change set to later nodes', async () => {
  const env = await fixture();
  try {
    const outcome = await executeFhRun({
      parsed: parseFhRunArgs([
        path.join(repo, 'examples', 'workflows', 'refine-loop.yaml'),
        '--task',
        'Add a health note',
        '--repo',
        env.target,
      ]),
      root: env.root,
      env: {},
    });
    assert.equal(outcome.result.status, 'COMPLETED');
    const nodes = Object.fromEntries(outcome.result.nodes.map((n) => [n.nodeId, n]));
    assert.equal(nodes.build.detail, 'loop converged after 1 iteration(s)');
    assert.match(nodes.diff.detail, /1 file\(s\) changed/);
    assert.equal(
      await readFile(
        path.join(outcome.result.state.workspace.workspacePath, 'docs', 'health.txt'),
        'utf8',
      ),
      'ok\n',
    );
    await assert.rejects(stat(path.join(env.target, 'docs', 'health.txt')), /ENOENT/);
  } finally {
    await cleanup(env);
  }
});
