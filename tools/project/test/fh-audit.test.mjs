import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { executeApproverInit, parseApproverArgs } from '../lib/fh-approver.mjs';
import {
  executeFhLineage,
  executeFhVerify,
  formatLineage,
  formatVerify,
} from '../lib/fh-audit.mjs';
import { executeFhDecide, executeFhResume, executeFhRun, parseFhRunArgs } from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PASS = 'correct horse battery';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-audit-'));
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await cp(
    path.join(repo, '.freehighlander', 'data-policy.yaml'),
    path.join(root, '.freehighlander', 'data-policy.yaml'),
  );
  return root;
}

const runExample = async (root, file, task = 'Add a health note') =>
  executeFhRun({
    parsed: parseFhRunArgs([path.join(repo, 'examples', 'workflows', file), '--task', task]),
    root,
    env: {},
  });

const statePath = (root, runId) =>
  path.join(root, '.freehighlander', 'runtime', 'runs', runId, 'state.json');

test('verify passes for an untouched run and reports what it checked', async () => {
  const root = await fixture();
  try {
    const { result } = await runExample(root, 'plan-review.yaml');
    const report = await executeFhVerify({ parsed: { runId: result.runId }, root });
    assert.equal(report.ok, true, report.errors.join('; '));
    assert.deepEqual(report.errors, []);
    const text = formatVerify(report);
    assert.match(text, /ok: workflow hash matches the run/);
    assert.match(text, /ok: 2 artifact file\(s\) match their recorded hashes/);
    assert.match(text, /verify: OK/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verify detects tampered artifacts, outputs, workflow files and telemetry', async () => {
  const root = await fixture();
  try {
    const workflow = path.join(root, 'wf.yaml');
    await cp(path.join(repo, 'examples', 'workflows', 'plan-review.yaml'), workflow);
    const { result } = await executeFhRun({
      parsed: parseFhRunArgs([workflow, '--task', 'x']),
      root,
      env: {},
    });
    const runId = result.runId;
    const state = JSON.parse(await readFile(statePath(root, runId), 'utf8'));

    await writeFile(state.artifacts.plan.path, 'tampered output', 'utf8');
    let report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(
      report.errors.join('\n'),
      /artifact plan: file content does not match the recorded hash/,
    );
    assert.match(formatVerify(report), /verify: FAILED/);
    await writeFile(state.artifacts.plan.path, state.outputs.plan, 'utf8');

    state.outputs.review = 'changed in state';
    await writeFile(statePath(root, runId), JSON.stringify(state), 'utf8');
    report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(
      report.errors.join('\n'),
      /output review: state output does not match its artifact hash/,
    );
    state.outputs.review = JSON.parse(
      await readFile(statePath(root, runId), 'utf8'),
    ).outputs.review;

    await writeFile(
      workflow,
      (await readFile(workflow, 'utf8')).replace('version: 1.0.0', 'version: 1.0.1'),
      'utf8',
    );
    report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(report.errors.join('\n'), /workflow file changed since the run/);

    await rm(state.artifacts.plan.path);
    report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(report.warnings.join('\n'), /artifact plan: file not found/);

    // telemetry that disagrees with the state is an error; missing telemetry is a warning
    const events = path.join(root, '.freehighlander', 'runtime', 'events.jsonl');
    const lines = (await readFile(events, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const event of lines)
      if (event.type === 'artifact.created' && event.payload.nodeId === 'plan')
        event.payload.outputHash = 'f'.repeat(64);
    await writeFile(events, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(
      report.errors.join('\n'),
      /artifact plan: telemetry hash differs from the run state/,
    );
    await rm(events);
    report = await executeFhVerify({ parsed: { runId }, root });
    assert.match(report.warnings.join('\n'), /no telemetry events found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verify re-checks signed human decisions and lineage shows models, approvals and artifacts', async () => {
  const root = await fixture();
  try {
    const home = path.join(root, 'approvers');
    const env = { FH_APPROVER_HOME: home };
    const queue = [PASS, PASS];
    await executeApproverInit({
      parsed: parseApproverArgs(['init', '--id', 'alice']),
      root,
      env,
      readPassphrase: async () => queue.shift(),
    });

    const { result } = await runExample(root, 'plan-human-gate.yaml');
    const runId = result.runId;
    await executeFhDecide({
      parsed: parseFhRunArgs(['decide', runId, '--node', 'approve', '--approve', '--by', 'alice']),
      root,
      env,
      readPassphrase: async () => PASS,
    });
    const done = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(done.result.status, 'COMPLETED');

    const report = await executeFhVerify({ parsed: { runId }, root });
    assert.equal(report.ok, true, report.errors.join('; '));
    assert.deepEqual(
      report.approvals.map((a) => [a.nodeId, a.approverId, a.verified]),
      [['approve', 'alice', true]],
    );
    assert.match(formatVerify(report), /APPROVE approve by alice \(signature verified\)/);

    const thread = await executeFhLineage({ parsed: { runId }, root });
    const byId = Object.fromEntries(thread.nodes.map((n) => [n.id, n]));
    assert.deepEqual(byId.handoff.after, ['approve']);
    assert.equal(byId.approve.approval.approverId, 'alice');
    assert.equal(byId.plan.models[0].model, 'local-planner');
    assert.match(byId.plan.artifactHash, /^[0-9a-f]{64}$/);
    const text = formatLineage(thread);
    assert.match(text, /PASSED\s+approve \(HUMAN\)\s+APPROVE by alice\s+after plan/);
    assert.match(text, /budget: calls=2/);

    // forging the recorded decision is caught
    const state = JSON.parse(await readFile(statePath(root, runId), 'utf8'));
    state.decisions.approve.decision = 'DENY';
    await writeFile(statePath(root, runId), JSON.stringify(state), 'utf8');
    const forged = await executeFhVerify({ parsed: { runId }, root });
    assert.equal(forged.ok, false);
    assert.match(forged.errors.join('\n'), /decision for approve does not verify/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lineage surfaces the commit and works without the workflow file; argument parsing', async () => {
  const root = await fixture();
  try {
    const { writeRunState } = await import('../../../packages/runner/dist/index.js');
    await writeRunState(path.join(root, '.freehighlander', 'runtime', 'runs'), {
      schemaVersion: 1,
      runId: 'run-commit-0001',
      workflowHash: 'a'.repeat(64),
      task: 'ship',
      states: { commit: 'PASSED' },
      outputs: {
        commit: JSON.stringify({
          branch: 'fh/run/abc',
          headRevision: 'c'.repeat(40),
          paths: ['a.txt'],
        }),
      },
      details: {},
      artifacts: {},
      bindingPlanHashes: {},
      pendingHuman: {},
      decisions: {},
    });
    const thread = await executeFhLineage({ parsed: { runId: 'run-commit-0001' }, root });
    assert.equal(thread.commit.branch, 'fh/run/abc');
    assert.match(
      formatLineage(thread),
      /commit: fh\/run\/abc @ cccccccccccc \(1 file\(s\), via commit\)/,
    );
    const report = await executeFhVerify({ parsed: { runId: 'run-commit-0001' }, root });
    assert.match(report.warnings.join('\n'), /workflow file could not be re-read/);
    await assert.rejects(
      executeFhVerify({ parsed: { runId: 'run-missing-0001' }, root }),
      /run state not found/,
    );

    assert.equal(parseFhRunArgs(['verify', 'abcdefgh-1']).command, 'verify');
    assert.equal(parseFhRunArgs(['lineage', 'abcdefgh-1', '--json']).json, true);
    assert.throws(() => parseFhRunArgs(['verify']), /run id is required/);
    assert.throws(() => parseFhRunArgs(['verify', 'abcdefgh-1', '--json']), /unknown option/);
    assert.throws(() => parseFhRunArgs(['lineage', 'abcdefgh-1', '--wat']), /unknown option/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
