import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  CHANGES_SCHEMA,
  MockProviderAdapter,
  buildNodeApprovalRequest,
  parseChanges,
  parseRunnableWorkflow,
  recordOperatorDecision,
  runWorkflow,
  validateChangePath,
  withDecision,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const changes = (files, summary = 'change') => JSON.stringify({ summary, files });

function fakePort(overrides = {}) {
  const calls = [];
  return {
    calls,
    async ensure(runId, previous) {
      calls.push(['ensure', previous ?? null]);
      return { ref: `ws-${runId}` };
    },
    async applyChanges(files) {
      calls.push(['apply', files.map((f) => f.path)]);
      return files.map((f) => ({ path: f.path, bytes: f.content.length, sha256: 'a'.repeat(64) }));
    },
    async runCommand(id, timeoutMs) {
      calls.push(['run', id, timeoutMs]);
      return { commandId: id, exitCode: 0, timedOut: false, durationMs: 3, outputTail: 'ok' };
    },
    async diff() {
      calls.push(['diff']);
      return {
        diff: '--- a\n+++ b\n+hello\n',
        diffHash: 'b'.repeat(64),
        manifest: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
        budgetViolations: [],
      };
    },
    ...overrides,
  };
}

const pipeline = (extraNodes = [], extraEdges = [], commandOverrides = {}) => ({
  id: 'wf',
  version: '1.0.0',
  roles: {
    coder: { model: 'm', instructions: 'Code.', output: { type: 'changes' } },
    reviewer: { model: 'm', instructions: 'Review.' },
  },
  nodes: [
    { id: 'code', kind: 'MODEL', role: 'coder' },
    { id: 'apply', kind: 'COMMAND', command: { action: 'apply-changes', from: 'code' } },
    {
      id: 'test',
      kind: 'COMMAND',
      command: { action: 'run', id: 'unit-tests', timeoutMs: 5000, ...commandOverrides },
    },
    { id: 'diff', kind: 'COMMAND', command: { action: 'diff' } },
    ...extraNodes,
  ],
  edges: [
    { from: 'code', to: 'apply' },
    { from: 'apply', to: 'test' },
    { from: 'test', to: 'diff' },
    ...extraEdges,
  ],
});

const coderProvider = (reply) => ({
  id: 'mock',
  capabilities: () => new Set(),
  health: async () => ({ available: true }),
  invoke: async (request) => ({ output: reply, model: request.model }),
});

const run = (raw, port, reply = changes([{ path: 'src/a.ts', content: 'hello\n' }]), extra = {}) =>
  runWorkflow({
    spec: parseRunnableWorkflow(raw),
    task: 't',
    provider: coderProvider(reply),
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    ...(port ? { workspace: port } : {}),
    ...extra,
  });

test('apply → run → diff executes through the port and records evidence and tool events', async () => {
  const port = fakePort();
  const sink = new InMemoryEventSink();
  const result = await run(pipeline(), port, undefined, { sink });
  assert.equal(result.status, 'COMPLETED');
  assert.deepEqual(
    port.calls.map((c) => c[0]),
    ['ensure', 'apply', 'run', 'diff'],
  );
  assert.deepEqual(port.calls[1], ['apply', ['src/a.ts']]);
  assert.deepEqual(port.calls[2], ['run', 'unit-tests', 5000]);
  assert.match(result.state.outputs.diff, /^diff b+\nsrc\/a\.ts \(\+1\/-0\)\n\n--- a/);
  assert.equal(JSON.parse(result.state.outputs.test).exitCode, 0);
  assert.equal(JSON.parse(result.state.outputs.apply).written[0].path, 'src/a.ts');
  assert.equal(
    sink.events.filter((e) => e.type === 'tool.call.completed' && e.payload.ok).length,
    3,
  );
  assert.ok(
    sink.events.some((e) => e.type === 'tool.call.started' && e.payload.commandId === 'unit-tests'),
  );
  assert.deepEqual(result.state.workspace, { ref: `ws-${result.runId}` });
  assert.equal(result.nodes.find((n) => n.nodeId === 'diff').detail, '1 file(s) changed');
});

test('an invalid or unsafe change set is rejected before anything is written', async () => {
  for (const [files, pattern] of [
    [[{ path: '../escape.txt', content: 'x' }], /traversal/],
    [[{ path: '/etc/passwd', content: 'x' }], /relative/],
    [[{ path: '.git/config', content: 'x' }], /\.git/],
    [[{ path: 'a\\b.txt', content: 'x' }], /backslashes/],
    [
      [
        { path: 'a.txt', content: 'x' },
        { path: 'A.TXT', content: 'y' },
      ],
      /duplicate/,
    ],
  ]) {
    const port = fakePort();
    const result = await run(pipeline(), port, changes(files));
    assert.equal(result.status, 'FAILED');
    assert.match(result.nodes.find((n) => n.nodeId === 'apply').detail, pattern);
    assert.ok(!port.calls.some((c) => c[0] === 'apply'), 'nothing reaches the port');
  }
});

test('failing, timed-out and throwing commands fail the node with evidence', async () => {
  const failing = await run(
    pipeline(),
    fakePort({
      runCommand: async (id) => ({
        commandId: id,
        exitCode: 1,
        timedOut: false,
        durationMs: 1,
        outputTail: '2 tests failed',
      }),
    }),
  );
  assert.equal(failing.status, 'FAILED');
  assert.equal(
    failing.nodes.find((n) => n.nodeId === 'test').detail,
    'command unit-tests exited 1',
  );
  assert.match(failing.state.outputs.test, /2 tests failed/, 'the log is kept as evidence');
  assert.equal(failing.nodes.find((n) => n.nodeId === 'diff').state, 'BLOCKED');

  const timedOut = await run(
    pipeline(),
    fakePort({
      runCommand: async (id) => ({
        commandId: id,
        exitCode: 1,
        timedOut: true,
        durationMs: 9,
        outputTail: '',
      }),
    }),
  );
  assert.match(timedOut.nodes.find((n) => n.nodeId === 'test').detail, /timed out/);

  const throwing = await run(
    pipeline(),
    fakePort({
      runCommand: async () => {
        throw new Error('command denied: x');
      },
    }),
  );
  assert.match(
    throwing.nodes.find((n) => n.nodeId === 'test').detail,
    /workspace error: command denied/,
  );
});

test('diff fails closed on budget violations and on empty changes', async () => {
  const violated = await run(
    pipeline(),
    fakePort({
      diff: async () => ({
        diff: 'd',
        diffHash: 'c'.repeat(64),
        manifest: [{ path: '.github/x', additions: 1, deletions: 0 }],
        budgetViolations: ['FORBIDDEN_PATH'],
      }),
    }),
  );
  assert.equal(violated.status, 'FAILED');
  assert.match(
    violated.nodes.find((n) => n.nodeId === 'diff').detail,
    /change budget violated: FORBIDDEN_PATH/,
  );
  const empty = await run(
    pipeline(),
    fakePort({
      diff: async () => ({
        diff: '',
        diffHash: 'c'.repeat(64),
        manifest: [],
        budgetViolations: [],
      }),
    }),
  );
  assert.match(empty.nodes.find((n) => n.nodeId === 'diff').detail, /no changes were produced/);
});

test('COMMAND nodes need a configured workspace', async () => {
  const result = await run(pipeline(), undefined);
  assert.equal(result.status, 'FAILED');
  assert.match(result.nodes.find((n) => n.nodeId === 'apply').detail, /no workspace is configured/);
});

test('the workspace reference survives halt and resume (re-attach, never re-create)', async () => {
  const raw = pipeline(
    [
      { id: 'approve', kind: 'HUMAN' },
      { id: 'again', kind: 'COMMAND', command: { action: 'diff' } },
    ],
    [
      { from: 'diff', to: 'approve' },
      { from: 'approve', to: 'again' },
    ],
  );
  const parsed = parseRunnableWorkflow(raw);
  const port = fakePort();
  const base = {
    spec: parsed,
    task: 't',
    provider: coderProvider(changes([{ path: 'src/a.ts', content: 'x' }])),
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    workspace: port,
  };
  const first = await runWorkflow(base);
  assert.equal(first.status, 'HUMAN_REQUIRED');
  const request = buildNodeApprovalRequest({
    runId: first.state.runId,
    workflowHash: first.state.workflowHash,
    bindingPlanHashes: first.state.bindingPlanHashes,
    riskTier: parsed.riskTier,
    nodeId: 'approve',
    upstream: [{ id: 'diff', text: first.state.outputs.diff }],
  });
  const resumed = await runWorkflow({
    ...base,
    resume: withDecision(first.state, 'approve', recordOperatorDecision(request, 'me', 'APPROVE')),
  });
  assert.equal(resumed.status, 'COMPLETED');
  const ensures = port.calls.filter((c) => c[0] === 'ensure');
  assert.equal(ensures.length, 2);
  assert.deepEqual(
    ensures[1][1],
    first.state.workspace,
    'resume hands the saved reference back to the port',
  );
  assert.deepEqual(resumed.state.workspace, first.state.workspace);
});

test('run honours the remaining wall-clock budget', async () => {
  const raw = { ...pipeline(), budget: { run: { maxWallClockMs: 1000 } } };
  const clock = { now: 0 };
  const port = fakePort({
    applyChanges: async (files) => {
      clock.now = 5_000;
      return files.map((f) => ({ path: f.path, bytes: 1, sha256: 'a'.repeat(64) }));
    },
  });
  const result = await run(raw, port, undefined, { nowMs: () => clock.now });
  assert.equal(result.status, 'FAILED');
  assert.equal(
    result.nodes.find((n) => n.nodeId === 'test').detail,
    'budget exhausted: run wallClockMs',
  );
  assert.ok(!port.calls.some((c) => c[0] === 'run'), 'the command never starts');
});

test('COMMAND specs are validated at load time', () => {
  const bad = (mutate) => () => {
    const raw = pipeline();
    mutate(raw);
    return parseRunnableWorkflow(raw);
  };
  const node = (raw, id) => raw.nodes.find((n) => n.id === id);
  assert.throws(
    bad((r) => delete node(r, 'diff').command),
    /requires a command spec/,
  );
  assert.throws(
    bad((r) => (node(r, 'diff').command = { action: 'rm' })),
    /apply-changes, run, diff or commit/,
  );
  assert.throws(
    bad((r) => (node(r, 'test').command.id = 'Bad Id!')),
    /registered command id/,
  );
  assert.throws(
    bad((r) => (node(r, 'test').command.timeoutMs = 5)),
    /between 1000 and 3600000/,
  );
  assert.throws(
    bad((r) => (node(r, 'apply').command.from = 'test')),
    /direct predecessor/,
  );
  assert.throws(
    bad((r) => (r.roles.coder.output = { type: 'text' })),
    /outputs "changes"/,
  );
  assert.throws(
    bad((r) => (node(r, 'apply').command.from = undefined)),
    /from must be a non-empty string/,
  );
  assert.equal(parseRunnableWorkflow(pipeline()).commands.test.timeoutMs, 5000);
  const defaulted = pipeline();
  delete defaulted.nodes[2].command.timeoutMs;
  assert.equal(parseRunnableWorkflow(defaulted).commands.test.timeoutMs, 600000);

  const parallel = pipeline(
    [
      { id: 'fork', kind: 'PARALLEL' },
      { id: 'x', kind: 'COMMAND', command: { action: 'diff' } },
      { id: 'y', kind: 'MODEL', role: 'reviewer' },
      { id: 'join', kind: 'AGGREGATE' },
    ],
    [
      { from: 'diff', to: 'fork' },
      { from: 'fork', to: 'x' },
      { from: 'fork', to: 'y' },
      { from: 'x', to: 'join' },
      { from: 'y', to: 'join' },
    ],
  );
  assert.throws(() => parseRunnableWorkflow(parallel), /must not run inside a PARALLEL scope/);
});

test('change path and change set validation', () => {
  assert.equal(validateChangePath('src/app.ts'), undefined);
  assert.equal(validateChangePath('docs/my file.md'), undefined);
  for (const bad of [
    '',
    'a//b',
    './a',
    'a/./b',
    'a/../b',
    '.GIT/config',
    'a/.git/x',
    'C:/x',
    'a\u0000b',
    'x'.repeat(301),
    'a/ba$d',
  ]) {
    assert.ok(validateChangePath(bad), `rejected: ${JSON.stringify(bad.slice(0, 20))}`);
  }
  assert.equal(parseChanges('not json').ok, false);
  assert.equal(parseChanges(changes([])).ok, false);
  const big = parseChanges(changes([{ path: 'a.txt', content: 'x'.repeat(200_001) }]));
  assert.equal(big.ok, false);
  const ok = parseChanges(changes([{ path: 'a.txt', content: 'hi' }], 'do it'));
  assert.deepEqual(ok, { ok: true, summary: 'do it', files: [{ path: 'a.txt', content: 'hi' }] });
  assert.equal(CHANGES_SCHEMA.type, 'object');
  const many = parseChanges(
    changes(Array.from({ length: 12 }, () => ({ path: '../x', content: '' }))),
  );
  assert.equal(many.errors.length <= 10, true);
});

test('mock provider replays configured JSON for json/changes contracts', async () => {
  const mock = new MockProviderAdapter('m', undefined, undefined, {
    summary: 's',
    files: [{ path: 'p.txt', content: 'c' }],
  });
  const reply = await mock.invoke({
    logicalRole: 'coder',
    input: 'x\nFH_OUTPUT_CONTRACT:changes\nFH_OUTPUT_SCHEMA:' + JSON.stringify(CHANGES_SCHEMA),
    model: 'm',
    timeoutMs: 1,
  });
  assert.equal(parseChanges(reply.output).ok, true);
  const sample = await new MockProviderAdapter().invoke({
    logicalRole: 'coder',
    input: 'FH_OUTPUT_CONTRACT:changes\nFH_OUTPUT_SCHEMA:' + JSON.stringify(CHANGES_SCHEMA),
    model: 'm',
    timeoutMs: 1,
  });
  assert.equal(JSON.parse(sample.output).files.length, 1);
});

const commitFlow = (
  commit = { action: 'commit', message: 'Add health note', branchPrefix: 'fh/run' },
) => ({
  id: 'wf',
  version: '1.0.0',
  roles: { coder: { model: 'm', instructions: 'Code.', output: { type: 'changes' } } },
  nodes: [
    { id: 'code', kind: 'MODEL', role: 'coder' },
    { id: 'apply', kind: 'COMMAND', command: { action: 'apply-changes', from: 'code' } },
    { id: 'diff', kind: 'COMMAND', command: { action: 'diff' } },
    { id: 'approve', kind: 'HUMAN' },
    { id: 'commit', kind: 'COMMAND', command: commit },
  ],
  edges: [
    { from: 'code', to: 'apply' },
    { from: 'apply', to: 'diff' },
    { from: 'diff', to: 'approve' },
    { from: 'approve', to: 'commit' },
  ],
});

test('commit is only valid after a diff and a HUMAN approval, and its fields are validated', () => {
  assert.equal(parseRunnableWorkflow(commitFlow()).commands.commit.branchPrefix, 'fh/run');
  const noHuman = commitFlow();
  noHuman.nodes = noHuman.nodes.filter((n) => n.id !== 'approve');
  noHuman.edges = [
    { from: 'code', to: 'apply' },
    { from: 'apply', to: 'diff' },
    { from: 'diff', to: 'commit' },
  ];
  assert.throws(() => parseRunnableWorkflow(noHuman), /must come after a HUMAN approval node/);
  const noDiff = commitFlow();
  noDiff.nodes = noDiff.nodes.filter((n) => n.id !== 'diff');
  noDiff.edges = [
    { from: 'code', to: 'apply' },
    { from: 'apply', to: 'approve' },
    { from: 'approve', to: 'commit' },
  ];
  assert.throws(() => parseRunnableWorkflow(noDiff), /must come after a diff node/);
  for (const [override, pattern] of [
    [{ action: 'commit', message: 'x' }, /3-200 characters/],
    [{ action: 'commit', message: 'a\nb c' }, /3-200 characters/],
    [{ action: 'commit', message: 'x'.repeat(201) }, /3-200 characters/],
    [{ action: 'commit', message: 'fine message', branchPrefix: '../x' }, /safe branch prefix/],
    [{ action: 'commit', message: 'fine message', branchPrefix: 'a/' }, /safe branch prefix/],
    [{ action: 'commit', message: 'fine message', branchPrefix: 'a b' }, /safe branch prefix/],
    [{ action: 'commit' }, /message must be a non-empty string/],
  ]) {
    assert.throws(() => parseRunnableWorkflow(commitFlow(override)), pattern);
  }
  assert.equal(
    parseRunnableWorkflow(commitFlow({ action: 'commit', message: 'ok msg' })).commands.commit
      .branchPrefix,
    'fh/run',
  );
});

test('commit runs through the port after approval and records the result; unsupported ports fail', async () => {
  const parsed = parseRunnableWorkflow(commitFlow());
  const committed = {
    branch: 'fh/run/abcd1234',
    headRevision: 'c'.repeat(40),
    paths: ['src/a.ts'],
  };
  const provider = coderProvider(changes([{ path: 'src/a.ts', content: 'x' }]));
  const approveAndResume = async (workspace) => {
    const base = {
      spec: parsed,
      task: 't',
      provider,
      sink: new InMemoryEventSink(),
      dataPolicy,
      remote: false,
      workspace,
    };
    const first = await runWorkflow(base);
    assert.equal(first.status, 'HUMAN_REQUIRED');
    assert.ok(
      !workspace.calls.some((c) => c[0] === 'commit'),
      'nothing is committed before the human decision',
    );
    const request = buildNodeApprovalRequest({
      runId: first.state.runId,
      workflowHash: first.state.workflowHash,
      bindingPlanHashes: first.state.bindingPlanHashes,
      riskTier: parsed.riskTier,
      nodeId: 'approve',
      upstream: [{ id: 'diff', text: first.state.outputs.diff }],
    });
    return runWorkflow({
      ...base,
      resume: withDecision(
        first.state,
        'approve',
        recordOperatorDecision(request, 'me', 'APPROVE'),
      ),
    });
  };

  const port = fakePort({
    commit: async (input) => {
      port.calls.push(['commit', input]);
      return committed;
    },
  });
  const resumed = await approveAndResume(port);
  assert.equal(resumed.status, 'COMPLETED');
  assert.deepEqual(port.calls.find((c) => c[0] === 'commit')[1], {
    message: 'Add health note',
    branchPrefix: 'fh/run',
  });
  assert.deepEqual(JSON.parse(resumed.state.outputs.commit), committed);
  assert.equal(
    resumed.nodes.find((n) => n.nodeId === 'commit').detail,
    'committed 1 file(s) on branch fh/run/abcd1234',
  );

  const unsupported = await approveAndResume(fakePort());
  assert.equal(unsupported.status, 'FAILED');
  assert.match(
    unsupported.nodes.find((n) => n.nodeId === 'commit').detail,
    /does not support commits/,
  );

  const denied = await approveAndResume(
    fakePort({
      commit: async () => {
        throw new Error('GIT_WRITE capability is not active');
      },
    }),
  );
  assert.equal(denied.status, 'FAILED');
  assert.match(
    denied.nodes.find((n) => n.nodeId === 'commit').detail,
    /GIT_WRITE capability is not active/,
  );
});
