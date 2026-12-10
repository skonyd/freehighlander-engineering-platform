import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { executeApproverInit, parseApproverArgs } from '../lib/fh-approver.mjs';
import {
  buildNamedProviders,
  providerApiKey,
  executeFhCircuits,
  executeFhDecide,
  executeFhResume,
  executeFhRun,
  formatCircuits,
  formatDecideSummary,
  formatRunSummary,
  isLocalEndpoint,
  loadWorkflowFile,
  parseFhRunArgs,
  runExitCode,
} from '../lib/fh-run.mjs';

const PASS = 'correct horse battery';
const answers = (...values) => {
  const queue = [...values];
  return async () => queue.shift();
};
async function bootstrapApprover(root, home, id = 'tester') {
  await executeApproverInit({
    parsed: parseApproverArgs(['init', '--id', id]),
    root,
    env: { FH_APPROVER_HOME: home },
    readPassphrase: answers(PASS, PASS),
  });
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('argument parsing validates required inputs', () => {
  const parsed = parseFhRunArgs([
    'wf.yaml',
    '--task',
    'x',
    '--json',
    '--allow-remote-egress',
    '--by',
    'me',
  ]);
  assert.equal(parsed.file, 'wf.yaml');
  assert.equal(parsed.provider, 'mock');
  assert.equal(parsed.json, true);
  assert.equal(parsed.allowRemoteEgress, true);
  assert.throws(() => parseFhRunArgs(['--task', 'x']), /workflow file is required/);
  assert.throws(() => parseFhRunArgs(['wf.yaml']), /--task is required/);
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task']), /requires a value/);
  assert.throws(
    () => parseFhRunArgs(['wf.yaml', '--task', 'x', '--allow-remote-egress']),
    /requires --by <approver id>/,
  );
  assert.throws(
    () => parseFhRunArgs(['resume', 'abcdefgh-1', '--allow-remote-egress']),
    /requires --by <approver id>/,
  );
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task', 'x', '--bogus']), /unknown option/);
  assert.throws(() => parseFhRunArgs(['wf.yaml', '--task', 'x', '--provider', 'z']), /mock or/);
  assert.throws(
    () => parseFhRunArgs(['wf.yaml', '--task', 'x', '--provider', 'openai-compatible']),
    /--base-url/,
  );
  const remote = parseFhRunArgs([
    'w',
    '--task',
    't',
    '--provider',
    'openai-compatible',
    '--base-url',
    'http://h/v1',
  ]);
  assert.equal(remote.baseUrl, 'http://h/v1');
});

test('local endpoint detection', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:1234/v1'), true);
  assert.equal(isLocalEndpoint('http://localhost:11434/v1'), true);
  assert.equal(isLocalEndpoint('http://[::1]:1/v1'), true);
  assert.equal(isLocalEndpoint('https://api.example.com/v1'), false);
});

test('fh run executes the shipped example offline and indexes the run in SQLite', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(runExitCode('COMPLETED'), 0);
    assert.equal(runExitCode('FAILED'), 1);
    assert.equal(runExitCode('HUMAN_REQUIRED'), 2);
    assert.match(formatRunSummary(outcome), /status=COMPLETED/);
    const events = (await readFile(outcome.eventsFile, 'utf8')).trim().split('\n');
    assert.ok(events.length >= 10);

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(outcome.databasePath);
    const row = db.prepare('SELECT status, model_call_count AS calls FROM runs').get();
    db.close();
    assert.deepEqual({ ...row }, { status: 'COMPLETED', calls: 2 });

    const workflow = await loadWorkflowFile(parsed.file);
    assert.equal(workflow.workflow.definition.id, 'plan-review');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run falls back across declared providers offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-fallback-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review-fallback.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    const events = (await readFile(outcome.eventsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.type === 'provider.unavailable'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('named providers use per-provider API keys and detect remote endpoints', () => {
  const providers = buildNamedProviders(
    {
      local: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' },
      cloud: { type: 'openai-compatible', baseUrl: 'https://api.example.com/v1' },
      fake: { type: 'mock' },
    },
    { FH_PROVIDER_API_KEY_CLOUD: 'k1', FH_PROVIDER_API_KEY: 'k0' },
  );
  assert.equal(providers.local.remote, false);
  assert.equal(providers.cloud.remote, true);
  assert.equal(providers.fake.remote, false);
  assert.equal(providers.cloud.adapter.id, 'cloud');
});

test('fh run halts at a HUMAN node, records a decision and resumes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-human-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-human-gate.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const home = path.join(root, 'approver-home');
    const env = { FH_APPROVER_HOME: home };
    await bootstrapApprover(root, home);
    const first = await executeFhRun({ parsed, root, env: {} });
    assert.equal(first.result.status, 'HUMAN_REQUIRED');
    assert.match(formatRunSummary(first), /review:  npm run fh -- run decide/);
    const runId = first.result.runId;

    const review = parseFhRunArgs(['decide', runId, '--node', 'approve']);
    const reviewed = await executeFhDecide({ parsed: review, root });
    assert.equal(reviewed.recorded, false);
    assert.match(formatDecideSummary(reviewed, review), /reviewed output/);

    const stillHalted = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(stillHalted.result.status, 'HUMAN_REQUIRED');

    await assert.rejects(
      executeFhDecide({
        parsed: parseFhRunArgs(['decide', runId, '--node', 'approve', '--approve']),
        root,
      }),
      /--by/,
    );
    await assert.rejects(
      executeFhDecide({ parsed: parseFhRunArgs(['decide', runId, '--node', 'plan']), root }),
      /not awaiting/,
    );

    const decide = parseFhRunArgs([
      'decide',
      runId,
      '--node',
      'approve',
      '--approve',
      '--by',
      'tester',
    ]);
    await assert.rejects(
      executeFhDecide({
        parsed: decide,
        root,
        env,
        readPassphrase: async () => 'wrong passphrase!!',
      }),
      /incorrect passphrase/,
    );
    await assert.rejects(
      executeFhDecide({
        parsed: parseFhRunArgs([
          'decide',
          runId,
          '--node',
          'approve',
          '--approve',
          '--by',
          'mallory',
        ]),
        root,
        env,
        readPassphrase: async () => PASS,
      }),
      /not trusted/,
    );
    const decided = await executeFhDecide({
      parsed: decide,
      root,
      env,
      readPassphrase: async () => PASS,
    });
    assert.equal(decided.recorded, true);
    assert.equal(decided.decision.signature.algorithm, 'ed25519');
    assert.match(formatDecideSummary(decided, decide), /recorded APPROVE/);

    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(resumed.databasePath);
    const row = db.prepare('SELECT status FROM runs WHERE run_id = ?').get(runId);
    db.close();
    assert.equal(row.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('decide/resume argument parsing', () => {
  assert.throws(() => parseFhRunArgs(['decide']), /run id is required/);
  assert.throws(() => parseFhRunArgs(['decide', 'abcdefgh-1']), /--node is required/);
  assert.throws(
    () => parseFhRunArgs(['decide', 'abcdefgh-1', '--node', 'n', '--approve', '--deny']),
    /either/,
  );
  assert.throws(() => parseFhRunArgs(['resume', 'abcdefgh-1', '--wat']), /unknown option/);
  assert.throws(() => parseFhRunArgs(['resume', 'abcdefgh-1', '--by']), /requires a value/);
  assert.throws(
    () => parseFhRunArgs(['resume', 'abcdefgh-1', '--provider', 'openai-compatible']),
    /--base-url/,
  );
  const ok = parseFhRunArgs([
    'resume',
    'abcdefgh-1',
    '--allow-remote-egress',
    '--by',
    'me',
    '--json',
  ]);
  assert.equal(ok.command, 'resume');
  assert.equal(ok.allowRemoteEgress, true);
  assert.equal(parseFhRunArgs(['decide', 'abcdefgh-1', '--node', 'n', '--deny']).decision, 'DENY');
});

test('circuits command lists and resets persisted breaker state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-circuits-'));
  try {
    assert.match(
      formatCircuits(
        await executeFhCircuits({ parsed: parseFhRunArgs(['circuits']), root, nowMs: 0 }),
      ),
      /no circuit state/,
    );
    const { openFileCircuitStore } = await import('../../../packages/runner/dist/index.js');
    const store = await openFileCircuitStore(
      path.join(root, '.freehighlander', 'runtime', 'circuits.json'),
    );
    await store.save('alpha', {
      state: 'OPEN',
      consecutiveAvailabilityFailures: 3,
      openedAtMs: 0,
      nextProbeAtMs: 30_000,
    });
    await store.save('beta', { state: 'CLOSED', consecutiveAvailabilityFailures: 0 });
    const listed = formatCircuits(
      await executeFhCircuits({ parsed: parseFhRunArgs(['circuits']), root, nowMs: 10_000 }),
    );
    assert.match(listed, /alpha\s+OPEN\s+failures=3\s+next probe in 20s/);
    const one = await executeFhCircuits({
      parsed: parseFhRunArgs(['circuits', '--reset', 'alpha']),
      root,
      nowMs: 0,
    });
    assert.deepEqual(Object.keys(one.circuits), ['beta']);
    assert.match(formatCircuits(one), /reset: alpha/);
    const all = await executeFhCircuits({
      parsed: parseFhRunArgs(['circuits', '--reset-all']),
      root,
      nowMs: 0,
    });
    assert.deepEqual(all.circuits, {});
    assert.throws(() => parseFhRunArgs(['circuits', '--reset']), /requires a value/);
    assert.throws(() => parseFhRunArgs(['circuits', '--reset', 'a', '--reset-all']), /either/);
    assert.throws(() => parseFhRunArgs(['circuits', '--x']), /unknown option/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run executes the shipped parallel fan-out/fan-in example offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-parallel-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'parallel-review.yaml'),
      '--task',
      'Review the health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(outcome.result.nodes.length, 7);
    assert.ok(outcome.result.nodes.every((node) => node.state === 'PASSED'));
    assert.match(formatRunSummary(outcome), /joined 3 branches/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run executes the verdict example and escalates NEEDS_HUMAN through decide/resume', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-verdict-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const home = path.join(root, 'approver-home');
    const env = { FH_APPROVER_HOME: home };
    await bootstrapApprover(root, home);
    const example = path.join(repo, 'examples', 'workflows', 'code-review-verdict.yaml');
    const passed = await executeFhRun({
      parsed: parseFhRunArgs([example, '--task', 'Add a health endpoint']),
      root,
      env: {},
    });
    assert.equal(passed.result.status, 'COMPLETED');

    const { writeFile } = await import('node:fs/promises');
    const escalating = path.join(root, 'escalate.yaml');
    await writeFile(
      escalating,
      (await readFile(example, 'utf8')).replace('mockVerdict: PASS', 'mockVerdict: NEEDS_HUMAN'),
      'utf8',
    );
    const halted = await executeFhRun({
      parsed: parseFhRunArgs([escalating, '--task', 'Add a health endpoint']),
      root,
      env: {},
    });
    assert.equal(halted.result.status, 'HUMAN_REQUIRED');
    const runId = halted.result.runId;

    const review = parseFhRunArgs(['decide', runId, '--node', 'review']);
    const reviewed = await executeFhDecide({ parsed: review, root });
    assert.match(formatDecideSummary(reviewed, review), /NEEDS_HUMAN/);

    const decide = parseFhRunArgs([
      'decide',
      runId,
      '--node',
      'review',
      '--approve',
      '--by',
      'tester',
    ]);
    assert.equal(
      (await executeFhDecide({ parsed: decide, root, env, readPassphrase: async () => PASS }))
        .recorded,
      true,
    );
    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run reports budget usage and the budgeted example completes offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-budget-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'budgeted-pipeline.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const outcome = await executeFhRun({ parsed, root, env: {} });
    assert.equal(outcome.result.status, 'COMPLETED');
    assert.equal(outcome.result.state.budget.calls, 2);
    assert.match(
      formatRunSummary(outcome),
      /budget:  calls=2 tokens=\d+ cost=\$[\d.e-]+ elapsed=\d+s/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelled runs are resumable and report exit code 130', async () => {
  assert.equal(runExitCode('CANCELLED'), 130);
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-cancel-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const controller = new AbortController();
    controller.abort();
    const parsed = parseFhRunArgs([
      path.join(repo, 'examples', 'workflows', 'plan-review.yaml'),
      '--task',
      'Add a health endpoint',
    ]);
    const cancelled = await executeFhRun({ parsed, root, env: {}, signal: controller.signal });
    assert.equal(cancelled.result.status, 'CANCELLED');
    assert.match(formatRunSummary(cancelled), /cancelled: continue with/);
    const resumed = await executeFhResume({
      parsed: parseFhRunArgs(['resume', cancelled.result.runId]),
      root,
      env: {},
    });
    assert.equal(resumed.result.status, 'COMPLETED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function haltedHumanRun(root) {
  await mkdir(path.join(root, '.freehighlander'), { recursive: true });
  await cp(
    path.join(repo, '.freehighlander', 'data-policy.yaml'),
    path.join(root, '.freehighlander', 'data-policy.yaml'),
  );
  const parsed = parseFhRunArgs([
    path.join(repo, 'examples', 'workflows', 'plan-human-gate.yaml'),
    '--task',
    'Add a health endpoint',
  ]);
  return (await executeFhRun({ parsed, root, env: {} })).result.runId;
}

test('unsigned, forged or untrusted decisions are rejected on resume (fail-closed)', async () => {
  const {
    readRunState,
    recordOperatorDecision,
    buildNodeApprovalRequest,
    withDecision,
    writeRunState,
  } = await import('../../../packages/runner/dist/index.js');
  const { createHash } = await import('node:crypto');
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-forge-'));
  try {
    const home = path.join(root, 'approver-home');
    const runId = await haltedHumanRun(root);
    const runsDir = path.join(root, '.freehighlander', 'runtime', 'runs');

    // no approver configured at all: even a perfectly hash-bound decision is not accepted
    const state = await readRunState(runsDir, runId);
    const spec = await loadWorkflowFile(state.workflowFile);
    const request = buildNodeApprovalRequest({
      runId,
      workflowHash: state.workflowHash,
      bindingPlanHashes: state.bindingPlanHashes,
      riskTier: spec.riskTier,
      nodeId: 'approve',
      upstream: [{ id: 'plan', text: state.outputs.plan }],
    });
    const unsigned = recordOperatorDecision(request, 'agent', 'APPROVE');
    await writeRunState(runsDir, withDecision(state, 'approve', unsigned));
    const noTrust = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(noTrust.result.status, 'HUMAN_REQUIRED');
    assert.match(
      noTrust.result.nodes.find((n) => n.nodeId === 'approve').detail,
      /no trusted approvers/,
    );

    // a trusted approver exists, but the agent still cannot sign: unsigned and fake signatures fail
    await bootstrapApprover(root, home);
    const unsignedAgain = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.match(
      unsignedAgain.result.nodes.find((n) => n.nodeId === 'approve').detail,
      /not signed/,
    );

    const fake = {
      ...unsigned,
      approverId: 'tester',
      decisionHash: createHash('sha256').update('x').digest('hex'),
      signature: {
        algorithm: 'ed25519',
        approverId: 'tester',
        signedAt: new Date().toISOString(),
        signature: Buffer.alloc(64).toString('base64'),
      },
    };
    await writeRunState(runsDir, {
      ...(await readRunState(runsDir, runId)),
      decisions: { approve: fake },
    });
    const forged = await executeFhResume({
      parsed: parseFhRunArgs(['resume', runId]),
      root,
      env: {},
    });
    assert.equal(forged.result.status, 'HUMAN_REQUIRED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approver init builds a sponsored trust chain and list reports it', async () => {
  const { executeApproverList, formatApproverInit, formatApproverList, readTrustStore, trustFile } =
    await import('../lib/fh-approver.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'fh-approver-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    const home = path.join(root, 'home');
    const env = { FH_APPROVER_HOME: home };
    const init = (args, ...secrets) =>
      executeApproverInit({
        parsed: parseApproverArgs(['init', ...args]),
        root,
        env,
        readPassphrase: answers(...secrets),
      });

    assert.match(
      formatApproverList(await executeApproverList({ root })),
      /no approvers configured/,
    );
    const rootApprover = await init(['--id', 'alice'], PASS, PASS);
    assert.equal(rootApprover.root, true);
    assert.match(formatApproverInit(rootApprover), /trust root/);

    await assert.rejects(init(['--id', 'bob'], PASS, PASS), /--sponsor/);
    await assert.rejects(init(['--id', 'bob', '--sponsor', 'nobody'], PASS, PASS), /not trusted/);
    await assert.rejects(
      init(['--id', 'alice', '--sponsor', 'alice'], PASS, PASS),
      /already exists/,
    );
    await assert.rejects(
      init(['--id', 'bob', '--sponsor', 'alice'], 'wrong passphrase!!', PASS, PASS),
      /incorrect passphrase/,
    );
    await assert.rejects(
      init(
        ['--id', 'bob', '--sponsor', 'alice'],
        PASS,
        'another passphrase 1',
        'mismatch passphrase',
      ),
      /do not match/,
    );
    await assert.rejects(
      init(['--id', 'bob', '--sponsor', 'alice'], PASS, 'short', 'short'),
      /at least 12/,
    );

    const bob = await init(
      ['--id', 'bob', '--sponsor', 'alice'],
      PASS,
      'bobs long passphrase',
      'bobs long passphrase',
    );
    assert.equal(bob.sponsor, 'alice');
    assert.match(formatApproverInit(bob), /sponsored by alice/);
    const listed = await executeApproverList({ root });
    assert.deepEqual(
      listed.approvers.map((a) => [a.id, a.trusted, a.addedBy]),
      [
        ['alice', true, null],
        ['bob', true, 'alice'],
      ],
    );
    assert.match(formatApproverList(listed), /bob\s+TRUSTED\s+\w+\s+sponsor=alice/);

    // hand-editing the trust store cannot add an approver: the entry has no valid sponsor signature
    const store = await readTrustStore(root);
    const evil = { ...store.approvers[1], id: 'mallory' };
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      trustFile(root),
      JSON.stringify({ ...store, approvers: [...store.approvers, evil] }),
      'utf8',
    );
    const tampered = await executeApproverList({ root });
    assert.equal(tampered.approvers.find((a) => a.id === 'mallory').trusted, false);
    assert.ok(tampered.errors.length > 0);
    await assert.rejects(
      init(['--id', 'carol', '--sponsor', 'alice'], PASS, PASS, PASS),
      /invalid entries/,
    );

    await writeFile(trustFile(root), '{broken', 'utf8');
    await assert.rejects(executeApproverList({ root }), /unreadable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approver argument parsing', () => {
  assert.equal(parseApproverArgs(['list']).command, 'list');
  assert.throws(() => parseApproverArgs(['list', 'x']), /unexpected arguments/);
  assert.throws(() => parseApproverArgs([]), /unknown approver command/);
  assert.throws(() => parseApproverArgs(['init']), /--id is required/);
  assert.throws(() => parseApproverArgs(['init', '--id']), /requires a value/);
  assert.throws(() => parseApproverArgs(['init', '--id', 'x', '--wat', 'y']), /unknown option/);
  assert.throws(() => parseApproverArgs(['init', '--id', '../x']), /approver id/);
  assert.equal(parseApproverArgs(['init', '--id', 'ab', '--sponsor', 'cd']).sponsor, 'cd');
});

test('hosted providers need an API key and are treated as remote', () => {
  const specs = {
    'gemini-main': { type: 'gemini' },
    claude: { type: 'anthropic' },
    proxied: { type: 'anthropic', baseUrl: 'http://127.0.0.1:9999' },
  };
  assert.throws(
    () => buildNamedProviders(specs, {}),
    /gemini-main \(gemini\) needs an API key: set FH_PROVIDER_API_KEY_GEMINI_MAIN/,
  );
  const env = { FH_PROVIDER_API_KEY: 'shared', FH_PROVIDER_API_KEY_CLAUDE: 'own' };
  const providers = buildNamedProviders(specs, env);
  assert.equal(providers['gemini-main'].remote, true);
  assert.equal(providers.claude.remote, true);
  assert.equal(providers.proxied.remote, false, 'a local proxy endpoint is not remote');
  assert.equal(providers.claude.adapter.id, 'claude');
  assert.deepEqual(providerApiKey('my.prov-1', { FH_PROVIDER_API_KEY_MY_PROV_1: 'k' }), {
    name: 'FH_PROVIDER_API_KEY_MY_PROV_1',
    value: 'k',
  });
});

test('the committed trust root is pinned: replacing the root with a new self-signed chain is refused', async () => {
  const { execFileSync } = await import('node:child_process');
  const { loadTrust, committedTrustRoot, trustFile, readTrustStore } =
    await import('../lib/fh-approver.mjs');
  const { writeFile, rm: remove } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'fh-trust-pin-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.t', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    git('init', '-q', '-b', 'main');
    const home = path.join(root, 'approver-home');
    const env = { FH_APPROVER_HOME: home };
    const init = (args, ...secrets) =>
      executeApproverInit({
        parsed: parseApproverArgs(['init', ...args]),
        root,
        env,
        readPassphrase: answers(...secrets),
      });

    // not committed yet: nothing to pin, the chain alone decides
    await init(['--id', 'alice'], PASS, PASS);
    assert.equal(committedTrustRoot(root), null);
    assert.deepEqual([...(await loadTrust(root)).trusted.keys()], ['alice']);

    git('add', '-A');
    git('commit', '-q', '-m', 'trust root');
    assert.equal(committedTrustRoot(root).id, 'alice');
    assert.deepEqual([...(await loadTrust(root)).trusted.keys()], ['alice']);

    // an uncommitted, correctly sponsored addition is fine (chained to the pinned root)
    await init(
      ['--id', 'bob', '--sponsor', 'alice'],
      PASS,
      'bobs long passphrase',
      'bobs long passphrase',
    );
    assert.deepEqual([...(await loadTrust(root)).trusted.keys()], ['alice', 'bob']);

    // attack: delete the store and bootstrap a brand-new, self-consistent root
    const original = await readFile(trustFile(root), 'utf8');
    await remove(trustFile(root));
    const evilEnv = { FH_APPROVER_HOME: path.join(root, 'evil-home') };
    await executeApproverInit({
      parsed: parseApproverArgs(['init', '--id', 'mallory']),
      root,
      env: evilEnv,
      readPassphrase: answers('mallory long passphrase', 'mallory long passphrase'),
    });
    const forged = await loadTrust(root);
    assert.equal(forged.trusted.size, 0, 'a replaced root trusts nobody');
    assert.match(
      forged.errors.at(-1),
      /trust root differs from git HEAD \(expected approver "alice"\)/,
    );

    // restoring the reviewed file restores trust
    await writeFile(trustFile(root), original, 'utf8');
    assert.deepEqual([...(await loadTrust(root)).trusted.keys()], ['alice', 'bob']);
    assert.equal((await readTrustStore(root)).approvers.length, 2);

    // a deleted store with a committed root also trusts nobody
    await remove(trustFile(root));
    assert.equal((await loadTrust(root)).trusted.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('remote egress needs a signed override: bare flag, wrong passphrase and untrusted approvers fail closed', async () => {
  const {
    executeApproverRevoke,
    executeApproverList,
    formatApproverList,
    parseApproverArgs: parseApprover,
  } = await import('../lib/fh-approver.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-egress-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const home = path.join(root, 'approver-home');
    const env = { FH_APPROVER_HOME: home, FH_PROVIDER_API_KEY: 'test-key' };
    await bootstrapApprover(root, home, 'alice');
    const workflow = path.join(root, 'remote.yaml');
    await writeFile(
      workflow,
      `id: remote-flow
version: 1.0.0
classification: INTERNAL
providers:
  hosted: { type: anthropic, baseUrl: "http://127.0.0.1:9" }
roles:
  planner: { bindings: [plan-hosted], instructions: Plan. }
bindings:
  plan-hosted: { provider: hosted, model: m }
nodes:
  - { id: plan, kind: MODEL, role: planner }
edges: []
`,
    );
    // the loopback endpoint counts as local, so use mock for the run and a hosted check via obtainEgressGrant directly
    const { obtainEgressGrant } = await import('../lib/fh-approver.mjs');
    const common = { root, env, workflowHash: 'a'.repeat(64), classification: 'INTERNAL' };

    await assert.rejects(
      obtainEgressGrant({ ...common, by: undefined, readPassphrase: async () => PASS }),
      /requires --by/,
    );
    await assert.rejects(
      obtainEgressGrant({ ...common, by: 'mallory', readPassphrase: async () => PASS }),
      /not trusted/,
    );
    await assert.rejects(
      obtainEgressGrant({
        ...common,
        by: 'alice',
        readPassphrase: async () => 'wrong passphrase!!',
      }),
      /incorrect passphrase/,
    );
    const grant = await obtainEgressGrant({
      ...common,
      by: 'alice',
      readPassphrase: async () => PASS,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    assert.deepEqual(grant, {
      approverId: 'alice',
      signedAt: '2026-12-10T10:00:00.000Z',
      expiresAt: '2026-12-10T10:15:00.000Z',
    });

    // end to end: the run records the grant and a remote provider is only usable with it
    const parsed = parseFhRunArgs([
      workflow,
      '--task',
      't',
      '--allow-remote-egress',
      '--by',
      'alice',
    ]);
    const { executeFhRun: run } = await import('../lib/fh-run.mjs');
    await assert.rejects(
      run({ parsed, root, env, readPassphrase: async () => 'nope nope nope nope' }),
      /incorrect passphrase/,
    );
    const sinkRun = await run({ parsed, root, env, readPassphrase: async () => PASS });
    const events = (await readFile(sinkRun.eventsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const started = events.filter((e) => e.type === 'run.started').at(-1);
    assert.equal(started.payload.egressGrant.approverId, 'alice');

    // revocation: bob (sponsored by alice) is revoked by alice; alice (root) cannot be revoked
    const queue = [PASS, 'bobs long passphrase', 'bobs long passphrase'];
    await executeApproverInit({
      parsed: parseApprover(['init', '--id', 'bob', '--sponsor', 'alice']),
      root,
      env,
      readPassphrase: async () => queue.shift(),
    });
    await assert.rejects(
      executeApproverRevoke({
        parsed: parseApprover(['revoke', '--id', 'alice', '--by', 'bob']),
        root,
        env,
        readPassphrase: async () => 'bobs long passphrase',
      }),
      /root approver cannot be revoked/,
    );
    await assert.rejects(
      executeApproverRevoke({
        parsed: parseApprover(['revoke', '--id', 'ghost', '--by', 'alice']),
        root,
        env,
        readPassphrase: async () => PASS,
      }),
      /not trusted/,
    );
    await assert.rejects(
      executeApproverRevoke({
        parsed: parseApprover(['revoke', '--id', 'bob', '--by', 'ghost']),
        root,
        env,
        readPassphrase: async () => PASS,
      }),
      /not trusted/,
    );
    await assert.rejects(
      executeApproverRevoke({
        parsed: parseApprover(['revoke', '--id', 'bob', '--by', 'alice']),
        root,
        env,
        readPassphrase: async () => 'wrong passphrase!!',
      }),
      /incorrect passphrase/,
    );
    await executeApproverRevoke({
      parsed: parseApprover(['revoke', '--id', 'bob', '--by', 'alice']),
      root,
      env,
      readPassphrase: async () => PASS,
    });
    const listed = await executeApproverList({ root });
    assert.deepEqual(
      listed.approvers.map((a) => [a.id, a.revoked, a.trusted]),
      [
        ['alice', false, true],
        ['bob', true, false],
      ],
    );
    assert.match(formatApproverList(listed), /bob\s+REVOKED/);
    await assert.rejects(
      obtainEgressGrant({
        ...common,
        by: 'bob',
        readPassphrase: async () => 'bobs long passphrase',
      }),
      /not trusted/,
    );
    assert.throws(() => parseApprover(['revoke', '--id', 'bob']), /--by <approver id> is required/);
    assert.throws(
      () => parseApprover(['revoke', '--id', 'bob', '--sponsor', 'x']),
      /unknown option/,
    );
    assert.equal(parseApprover(['revoke', '--id', 'bob', '--by', 'alice']).by, 'alice');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fh run executes the debate example offline and escalates an unresolved debate to a human', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-run-debate-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const example = path.join(repo, 'examples', 'workflows', 'design-debate.yaml');
    const agreed = await executeFhRun({
      parsed: parseFhRunArgs([example, '--task', 'Move sessions to Redis']),
      root,
      env: {},
    });
    assert.equal(agreed.result.status, 'COMPLETED');
    assert.equal(JSON.parse(agreed.result.state.outputs.decide).status, 'CONSENSUS');

    const split = path.join(root, 'split.yaml');
    await writeFile(
      split,
      (await readFile(example, 'utf8')).replace(
        /(model-b: \{ type: mock, mockJson: \{ position:) approve/,
        '$1 revise',
      ),
      'utf8',
    );
    const escalated = await executeFhRun({
      parsed: parseFhRunArgs([split, '--task', 'Move sessions to Redis']),
      root,
      env: {},
    });
    assert.equal(escalated.result.status, 'HUMAN_REQUIRED');
    assert.equal(JSON.parse(escalated.result.state.outputs.decide).status, 'ESCALATED');
    assert.match(formatRunSummary(escalated), /review:  npm run fh -- run decide .* --node decide/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
