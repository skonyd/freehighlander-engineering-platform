import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { executeApproverInit, parseApproverArgs } from '../lib/fh-approver.mjs';
import {
  executeFhCheck,
  executeFhCleanup,
  executeFhExportPatch,
  formatCheck,
  formatCleanup,
  formatExportPatch,
} from '../lib/fh-check.mjs';
import { executeFhDecide, executeFhResume, executeFhRun, parseFhRunArgs } from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PASS = 'correct horse battery';
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...args], {
    cwd,
    encoding: 'utf8',
  });

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'fh-check-'));
  const root = path.join(base, 'platform');
  const target = path.join(base, 'target');
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  for (const file of ['data-policy.yaml', 'sandbox-policy.yaml', 'commands.yaml']) {
    await cp(path.join(repo, '.freehighlander', file), path.join(root, '.freehighlander', file));
  }
  await mkdir(target, { recursive: true });
  git(target, 'init', '-q', '-b', 'main');
  await writeFile(path.join(target, 'README.md'), 'hello\n');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'init');
  return { base, root, target, home: path.join(base, 'approvers') };
}

async function cleanup(env) {
  try {
    for (const line of git(env.target, 'worktree', 'list', '--porcelain').split('\n')) {
      if (line.startsWith('worktree ') && !line.endsWith(env.target)) {
        git(env.target, 'worktree', 'remove', '--force', line.slice(9));
      }
    }
  } catch {
    // best effort
  }
  await rm(env.base, { recursive: true, force: true });
}

const addApprover = (env, id = 'tester') => {
  const queue = [PASS, PASS];
  return executeApproverInit({
    parsed: parseApproverArgs(['init', '--id', id]),
    root: env.root,
    env: { FH_APPROVER_HOME: env.home },
    readPassphrase: async () => queue.shift(),
  });
};

test('check reports a ready pilot setup as OK without calling any model', async () => {
  const env = await fixture();
  try {
    await addApprover(env);
    const parsed = parseFhRunArgs([
      'check',
      path.join(repo, 'examples', 'workflows', 'code-change-pipeline.yaml'),
      '--repo',
      env.target,
    ]);
    const report = await executeFhCheck({ parsed, root: env.root, env: {}, health: false });
    assert.equal(report.ok, true, report.errors.join('; '));
    assert.equal(report.workflow.kinds.COMMAND, 3);
    assert.equal(report.workspace.head, git(env.target, 'rev-parse', 'HEAD').trim());
    assert.deepEqual(report.approvers.trusted, ['tester']);
    assert.ok(report.warnings.some((w) => /no run budget/.test(w)));
    assert.ok(
      !report.warnings.some((w) => /does not directly include/.test(w)),
      'the shipped example wires the evidence into the approval',
    );
    assert.ok(report.warnings.some((w) => /trust store is not committed to git/.test(w)));
    const text = formatCheck(report);
    assert.match(text, /check: OK/);
    assert.match(text, /workspace: repo=/);
  } finally {
    await cleanup(env);
  }
});

test('check finds missing keys, denied egress, unregistered commands, non-git repos and missing approvers', async () => {
  const env = await fixture();
  try {
    const parsed = parseFhRunArgs([
      'check',
      path.join(repo, 'examples', 'workflows', 'pilot-multi-model.yaml'),
      '--repo',
      path.join(env.base, 'not-a-repo'),
    ]);
    await mkdir(path.join(env.base, 'not-a-repo'), { recursive: true });
    const report = await executeFhCheck({ parsed, root: env.root, env: {}, health: false });
    assert.equal(report.ok, false);
    const text = report.errors.join('\n');
    assert.match(text, /set FH_PROVIDER_API_KEY_CLAUDE/);
    assert.match(text, /egress denied for INTERNAL data/);
    assert.match(text, /command "test" is not in the command registry/);
    assert.match(text, /not a git repository/);
    assert.match(text, /no trusted approver exists/);
    assert.match(formatCheck(report), /check: FAILED/);

    // approving egress and providing keys clears the provider errors
    const fixed = await executeFhCheck({
      parsed: { ...parsed, allowRemoteEgress: true },
      root: env.root,
      env: { FH_PROVIDER_API_KEY: 'k' },
      health: false,
    });
    assert.ok(!fixed.errors.some((e) => /provider/.test(e)));
  } finally {
    await cleanup(env);
  }
});

test('check warns about dirty target repos, open circuits, waived independence and online health', async () => {
  const env = await fixture();
  try {
    await addApprover(env);
    await writeFile(path.join(env.target, 'dirty.txt'), 'x');
    const { openFileCircuitStore } = await import('../../../packages/runner/dist/index.js');
    const store = await openFileCircuitStore(
      path.join(env.root, '.freehighlander', 'runtime', 'circuits.json'),
    );
    await store.save('strong', {
      state: 'OPEN',
      consecutiveAvailabilityFailures: 3,
      openedAtMs: 0,
      nextProbeAtMs: 9e15,
    });
    const waived = (
      await readFile(path.join(repo, 'examples', 'workflows', 'code-change-pipeline.yaml'), 'utf8')
    ).replace(
      'riskTier: HIGH',
      'riskTier: HIGH\nindependence: { enforce: false, reason: "pilot with a single model available" }',
    );
    const file = path.join(env.base, 'waived.yaml');
    await writeFile(file, waived);
    const report = await executeFhCheck({
      parsed: parseFhRunArgs(['check', file, '--repo', env.target]),
      root: env.root,
      env: {},
      health: true,
    });
    const text = report.warnings.join('\n');
    assert.match(text, /uncommitted changes/);
    assert.match(text, /provider strong circuit is OPEN/);
    assert.match(text, /independence waived: pilot with a single model/);
    assert.equal(report.workflow.independence, 'waived');
  } finally {
    await cleanup(env);
  }
});

test('check argument parsing', () => {
  assert.equal(parseFhRunArgs(['check', 'wf.yaml', '--offline', '--json']).offline, true);
  assert.equal(
    parseFhRunArgs(['check', 'wf.yaml', '--allow-remote-egress']).allowRemoteEgress,
    true,
  );
  assert.equal(
    parseFhRunArgs(['check', 'wf.yaml', '--repo', 'r', '--commands', 'c']).commands,
    'c',
  );
  assert.throws(() => parseFhRunArgs(['check']), /workflow file is required/);
  assert.throws(() => parseFhRunArgs(['check', 'wf.yaml', '--repo']), /requires a value/);
  assert.throws(() => parseFhRunArgs(['check', 'wf.yaml', '--wat']), /unknown option/);
  assert.equal(parseFhRunArgs(['export-patch', 'abcdefgh-1', '--out', 'x.patch']).out, 'x.patch');
  assert.throws(() => parseFhRunArgs(['export-patch']), /run id is required/);
  assert.throws(() => parseFhRunArgs(['export-patch', 'abcdefgh-1', '--wat']), /unknown option/);
  assert.throws(() => parseFhRunArgs(['export-patch', 'abcdefgh-1', '--out']), /requires a value/);
  assert.equal(parseFhRunArgs(['cleanup', 'abcdefgh-1', '--force']).force, true);
  assert.throws(() => parseFhRunArgs(['cleanup']), /run id is required/);
  assert.throws(() => parseFhRunArgs(['cleanup', 'abcdefgh-1', '--wat']), /unknown option/);
});

test('approved runs export a patch that applies to the target; cleanup removes the worktree', async () => {
  const env = await fixture();
  try {
    await addApprover(env);
    const envVars = { FH_APPROVER_HOME: env.home };
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'code-change-pipeline.yaml'),
      '--task',
      'Add a health note',
      '--repo',
      env.target,
    ]);
    const first = await executeFhRun({ parsed, root: env.root, env: {} });
    const runId = first.result.runId;
    assert.equal(first.result.status, 'HUMAN_REQUIRED');

    // not approved yet: nothing may be exported or cleaned up
    await assert.rejects(
      executeFhExportPatch({ parsed: { runId }, root: env.root }),
      /not fully approved/,
    );
    await assert.rejects(
      executeFhCleanup({ parsed: { runId, force: false }, root: env.root }),
      /not finished/,
    );

    await executeFhDecide({
      parsed: parseFhRunArgs(['decide', runId, '--node', 'approve', '--approve', '--by', 'tester']),
      root: env.root,
      env: envVars,
      readPassphrase: async () => PASS,
    });
    const done = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root: env.root,
      env: {},
    });
    assert.equal(done.result.status, 'COMPLETED');

    const exported = await executeFhExportPatch({ parsed: { runId }, root: env.root });
    assert.match(
      await readFile(exported.out, 'utf8'),
      /^diff --git a\/docs\/health\.txt b\/docs\/health\.txt/,
    );
    assert.match(formatExportPatch(exported), /git -C .* apply --check/);
    git(env.target, 'apply', '--check', exported.out);
    await assert.rejects(
      stat(path.join(env.target, 'docs', 'health.txt')),
      /ENOENT/,
      'export never touches the target',
    );
    const custom = await executeFhExportPatch({
      parsed: { runId, out: path.join(env.base, 'out', 'x.patch') },
      root: env.root,
    });
    assert.equal(path.basename(custom.out), 'x.patch');

    const removed = await executeFhCleanup({ parsed: { runId, force: false }, root: env.root });
    assert.match(formatCleanup(removed), /removed worktree/);
    await assert.rejects(stat(removed.removed), /ENOENT/);
    await assert.rejects(executeFhExportPatch({ parsed: { runId }, root: env.root }), /./);
  } finally {
    await cleanup(env);
  }
});

test('export-patch needs a workspace and refuses empty changes; cleanup refuses foreign paths', async () => {
  const env = await fixture();
  try {
    const { writeRunState } = await import('../../../packages/runner/dist/index.js');
    const runsDir = path.join(env.root, '.freehighlander', 'runtime', 'runs');
    const base = {
      schemaVersion: 1,
      runId: 'run-noworkspace-1',
      workflowHash: 'a'.repeat(64),
      task: 't',
      states: { a: 'PASSED' },
      outputs: {},
      details: {},
      artifacts: {},
      bindingPlanHashes: {},
      pendingHuman: {},
      decisions: {},
    };
    await writeRunState(runsDir, base);
    await assert.rejects(
      executeFhExportPatch({ parsed: { runId: base.runId }, root: env.root }),
      /no workspace to export/,
    );
    await assert.rejects(
      executeFhCleanup({ parsed: { runId: base.runId, force: true }, root: env.root }),
      /no workspace to clean up/,
    );

    const foreign = {
      ...base,
      runId: 'run-foreign-0001',
      workspace: { workspacePath: env.target, repositoryRoot: env.target },
    };
    await writeRunState(runsDir, foreign);
    await assert.rejects(
      executeFhCleanup({ parsed: { runId: foreign.runId, force: true }, root: env.root }),
      /outside the runtime directory/,
    );
    await assert.rejects(
      executeFhExportPatch({ parsed: { runId: foreign.runId }, root: env.root }),
      /no changes to export/,
    );
  } finally {
    await cleanup(env);
  }
});

test('check warns when a human approval would only see a model summary of the diff and test evidence', async () => {
  const env = await fixture();
  try {
    await addApprover(env);
    const example = await readFile(
      path.join(repo, 'examples', 'workflows', 'code-change-pipeline.yaml'),
      'utf8',
    );
    const thin = path.join(env.base, 'thin.yaml');
    await writeFile(
      thin,
      example
        .replace(/  - \{ from: diff, to: approve \}\n/, '')
        .replace(/  - \{ from: check, to: approve \}\n/, ''),
    );
    const report = await executeFhCheck({
      parsed: parseFhRunArgs(['check', thin, '--repo', env.target]),
      root: env.root,
      env: {},
      health: false,
    });
    const text = report.warnings.join('\n');
    assert.match(
      text,
      /human node approve does not directly include the diff evidence of node diff/,
    );
    assert.match(
      text,
      /human node approve does not directly include the run evidence of node check/,
    );
  } finally {
    await cleanup(env);
  }
});
