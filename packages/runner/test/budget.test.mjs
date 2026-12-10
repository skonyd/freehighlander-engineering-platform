import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  BudgetExceededError,
  BudgetLedger,
  buildNodeApprovalRequest,
  parseRunnableWorkflow,
  recordOperatorDecision,
  runWorkflow,
  withDecision,
} from '../dist/index.js';
import { costOf, estimateInputTokens, tokensOf } from '../dist/budget.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const spec = (budget, extra = {}) => ({ roles: {}, warnAt: 0.8, ...budget, ...extra });

test('ledger enforces calls, tokens and role scopes atomically and counts released calls', () => {
  const ledger = new BudgetLedger(
    spec({ run: { maxModelCalls: 3, maxTokens: 100 }, roles: { w: { maxTokens: 40 } } }),
    () => 0,
  );
  const first = ledger.reserve('w', 30, 0);
  // 30 reserved + 20 would exceed the role limit of 40 even though nothing has settled yet.
  assert.throws(
    () => ledger.reserve('w', 20, 0),
    (error) => error instanceof BudgetExceededError && error.violation.scope === 'role:w',
  );
  ledger.release(first);
  assert.equal(ledger.snapshot().calls, 1, 'a released call still counts');
  const second = ledger.reserve('w', 40, 0);
  ledger.settle(second, { tokens: 40, costUsd: 0 });
  assert.throws(() => ledger.reserve('w', 1, 0), /role:w tokens/);
  assert.throws(() => ledger.reserve('other', 70, 0), /run tokens 110\/100/);
  ledger.reserve('other', 10, 0);
  assert.throws(() => ledger.reserve('other', 1, 0), /run calls 3\/3/);
});

test('ledger warns once at warnAt and reports exceeded limits after settling', () => {
  const ledger = new BudgetLedger(spec({ run: { maxTokens: 100 } }), () => 0);
  const a = ledger.reserve('r', 10, 0);
  assert.deepEqual(
    ledger.settle(a, { tokens: 85, costUsd: 0 }).map((n) => n.kind),
    ['warning'],
  );
  const b = ledger.reserve('r', 5, 0);
  assert.deepEqual(ledger.settle(b, { tokens: 5, costUsd: 0 }), [], 'warning is emitted once');
  const c = ledger.reserve('r', 1, 0);
  const notices = ledger.settle(c, { tokens: 50, costUsd: 0 });
  assert.equal(notices[0].kind, 'exceeded');
  assert.equal(notices[0].consumed, 140);
});

test('cost limits and wall clock are enforced; snapshots keep elapsed time across restores', () => {
  let now = 1_000;
  const ledger = new BudgetLedger(
    spec({ run: { maxCostUsd: 1, maxWallClockMs: 5_000 } }),
    () => now,
  );
  const r = ledger.reserve('r', 10, 0.5);
  ledger.settle(r, { tokens: 10, costUsd: 0.9 });
  assert.throws(() => ledger.reserve('r', 1, 0.2), /run costUsd/);
  now += 2_000;
  assert.equal(ledger.remainingWallClockMs(), 3_000);
  const restored = new BudgetLedger(
    spec({ run: { maxWallClockMs: 5_000 } }),
    () => 10_000,
    ledger.snapshot(),
  );
  assert.equal(restored.elapsedMs(), 2_000, 'elapsed time survives a restore');
  assert.equal(new BudgetLedger(spec({}), () => 0).remainingWallClockMs(), undefined);
  now += 4_000;
  assert.throws(() => ledger.reserve('r', 1, 0), /wallClockMs/);
  const roleOnly = new BudgetLedger(spec({ roles: { r: { maxCostUsd: 1 } } }), () => 0);
  roleOnly.settle(roleOnly.reserve('r', 1, 0.2), { tokens: 1, costUsd: 0.6 });
  assert.throws(() => roleOnly.reserve('r', 1, 0.5), /role:r costUsd/);
});

test('usage and price helpers are conservative', () => {
  assert.equal(estimateInputTokens('abcdef'), 2);
  assert.equal(tokensOf({ totalTokens: 7 }, 1), 7);
  assert.equal(tokensOf({ inputTokens: 3, outputTokens: 4 }, 1), 7);
  assert.equal(tokensOf({ inputTokens: 3 }, 1), 3);
  assert.equal(tokensOf(undefined, 9), 9);
  const pricing = { inputPerMTokUsd: 1, outputPerMTokUsd: 4 };
  assert.equal(costOf(undefined, { totalTokens: 5 }, 5), 0);
  assert.equal(costOf(pricing, { inputTokens: 1_000_000, outputTokens: 500_000 }, 0), 3);
  assert.equal(
    costOf(pricing, { totalTokens: 1_000_000 }, 0),
    4,
    'unknown split is priced at the higher rate',
  );
  assert.equal(costOf(pricing, undefined, 1_000_000), 4);
});

const workflow = (budget, { nodes, edges, roles, bindings, providers } = {}) => ({
  id: 'wf',
  version: '1.0.0',
  ...(budget ? { budget } : {}),
  ...(providers ? { providers } : {}),
  ...(bindings ? { bindings } : {}),
  roles: roles ?? { writer: { model: 'm', instructions: 'Write.' } },
  nodes: nodes ?? [
    { id: 'a', kind: 'MODEL', role: 'writer' },
    { id: 'b', kind: 'MODEL', role: 'writer' },
    { id: 'c', kind: 'MODEL', role: 'writer' },
  ],
  edges: edges ?? [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
  ],
});

const provider = (usage = { inputTokens: 10, outputTokens: 10 }, hook) => ({
  calls: [],
  id: 'mock',
  capabilities: () => new Set(),
  health: async () => ({ available: true }),
  async invoke(request) {
    this.calls.push(request);
    await hook?.(request, this.calls.length);
    return { output: 'ok', model: request.model, usage };
  },
});

const run = (raw, adapter, extra = {}) =>
  runWorkflow({
    spec: parseRunnableWorkflow(raw),
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    ...extra,
  });

test('call budget stops the run: exhausted budget is never a pass and blocks successors', async () => {
  const adapter = provider();
  const sink = new InMemoryEventSink();
  const result = await run(workflow({ run: { maxModelCalls: 2 } }), adapter, { sink });
  assert.equal(result.status, 'FAILED');
  assert.deepEqual(
    result.nodes.map((n) => n.state),
    ['PASSED', 'PASSED', 'FAILED'],
  );
  assert.match(result.nodes[2].detail, /budget exhausted: run calls 2\/2/);
  assert.equal(adapter.calls.length, 2, 'the refused call never reaches the provider');
  const event = sink.events.find(
    (e) =>
      e.type === 'budget.exhausted' &&
      e.budget?.action === 'PAUSE_NEW_CALLS' &&
      e.payload.nodeId === 'c',
  );
  assert.equal(event.budget.scope, 'run');
  assert.equal(event.budget.unit, 'calls');
  assert.ok(
    sink.events.some((e) => e.type === 'node.completed' && e.payload.reason === 'budget_exhausted'),
  );
  assert.equal(result.state.budget.calls, 2);
});

test('token budget warns near the limit, then refuses new calls after real usage exceeds it', async () => {
  const adapter = provider({ inputTokens: 40, outputTokens: 20 });
  const sink = new InMemoryEventSink();
  const result = await run(workflow({ run: { maxTokens: 100 }, warnAt: 0.5 }), adapter, { sink });
  assert.equal(result.status, 'FAILED');
  assert.ok(sink.events.some((e) => e.type === 'budget.warning'));
  assert.ok(sink.events.some((e) => e.type === 'budget.exhausted' && e.budget.consumed === 120));
  assert.equal(adapter.calls.length, 2);
  assert.equal(result.state.budget.tokens, 120);
});

test('role budgets only limit their own role', async () => {
  const roles = {
    writer: { model: 'm', instructions: 'Write.' },
    reviewer: { model: 'm', instructions: 'Review.' },
  };
  const raw = workflow(
    { roles: { reviewer: { maxModelCalls: 1 } } },
    {
      roles,
      nodes: [
        { id: 'a', kind: 'MODEL', role: 'writer' },
        { id: 'b', kind: 'MODEL', role: 'reviewer' },
        { id: 'c', kind: 'MODEL', role: 'reviewer' },
        { id: 'd', kind: 'MODEL', role: 'writer' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'd' },
      ],
    },
  );
  const result = await run(raw, provider());
  assert.deepEqual(
    result.nodes.map((n) => [n.nodeId, n.state]),
    [
      ['a', 'PASSED'],
      ['b', 'PASSED'],
      ['c', 'FAILED'],
      ['d', 'BLOCKED'],
    ],
  );
  assert.match(result.nodes[2].detail, /role:reviewer calls/);
  assert.equal(result.state.budget.byRole.reviewer.calls, 1);
});

test('cost is computed from pricing and capped; unknown prices refuse to load', async () => {
  const priced = workflow(
    { run: { maxCostUsd: 0.0001 } },
    {
      roles: {
        writer: {
          model: 'm',
          instructions: 'W.',
          pricing: { inputPerMTokUsd: 10, outputPerMTokUsd: 30 },
        },
      },
    },
  );
  const result = await run(priced, provider({ inputTokens: 5, outputTokens: 5 }));
  assert.ok(result.state.budget.costUsd > 0);
  assert.equal(result.status, 'FAILED', 'second call is refused once the cost cap is crossed');

  assert.throws(
    () => parseRunnableWorkflow(workflow({ run: { maxCostUsd: 1 } })),
    /requires pricing for every role/,
  );
  assert.throws(
    () => parseRunnableWorkflow(workflow({ roles: { writer: { maxCostUsd: 1 } } })),
    /requires pricing for role writer/,
  );
  const withBindings = workflow(
    { run: { maxCostUsd: 1 } },
    {
      providers: { prov: { type: 'mock' } },
      bindings: {
        'bind-a': {
          provider: 'prov',
          model: 'm',
          pricing: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 },
        },
      },
      roles: { writer: { bindings: ['bind-a'], instructions: 'W.' } },
    },
  );
  assert.equal(parseRunnableWorkflow(withBindings).budget.run.maxCostUsd, 1);
});

test('budget survives halt and resume: consumption carries over and limits still apply', async () => {
  const raw = workflow(
    { run: { maxModelCalls: 2 } },
    {
      nodes: [
        { id: 'a', kind: 'MODEL', role: 'writer' },
        { id: 'h', kind: 'HUMAN' },
        { id: 'z', kind: 'MODEL', role: 'writer' },
        { id: 'y', kind: 'MODEL', role: 'writer' },
      ],
      edges: [
        { from: 'a', to: 'h' },
        { from: 'h', to: 'z' },
        { from: 'z', to: 'y' },
      ],
    },
  );
  const parsed = parseRunnableWorkflow(raw);
  const adapter = provider();
  const first = await runWorkflow({
    spec: parsed,
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
  });
  assert.equal(first.status, 'HUMAN_REQUIRED');
  assert.equal(first.state.budget.calls, 1);
  const request = buildNodeApprovalRequest({
    runId: first.state.runId,
    workflowHash: first.state.workflowHash,
    bindingPlanHashes: first.state.bindingPlanHashes,
    riskTier: parsed.riskTier,
    nodeId: 'h',
    upstream: [{ id: 'a', text: first.state.outputs.a }],
  });
  const resumeState = withDecision(
    first.state,
    'h',
    recordOperatorDecision(request, 'me', 'APPROVE'),
  );
  const resumed = await runWorkflow({
    spec: parsed,
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    resume: resumeState,
  });
  assert.equal(resumed.state.budget.calls, 2, 'resume continues from the persisted ledger');
  assert.equal(
    resumed.status,
    'FAILED',
    'the third call is refused: the limit did not reset on resume',
  );
  assert.equal(adapter.calls.length, 2);
});

test('timeouts: role timeout and remaining wall clock bound each call', async () => {
  const seen = [];
  const adapter = provider(undefined, (request) => seen.push(request.timeoutMs));
  const raw = workflow(
    { run: { maxWallClockMs: 50_000 } },
    { roles: { writer: { model: 'm', instructions: 'W.', timeoutMs: 30_000 } } },
  );
  let clock = 0;
  await run(raw, adapter, { nowMs: () => (clock += 10_000) });
  assert.ok(seen[0] <= 30_000 && seen[0] > 0);
  assert.ok(seen.slice(1).every((value) => value <= 30_000));
  assert.ok(
    seen.some((value) => value < 30_000),
    'remaining wall clock tightens later calls',
  );

  const timedOut = await run(workflow({ run: { maxWallClockMs: 5 } }), provider(), {
    nowMs: (() => {
      let t = 0;
      return () => (t += 10);
    })(),
  });
  assert.equal(timedOut.status, 'FAILED');
  assert.match(timedOut.nodes.find((n) => n.state === 'FAILED').detail, /wallClockMs/);
});

test('cancellation stops new nodes, keeps the run resumable and later completes', async () => {
  const controller = new AbortController();
  const adapter = provider(undefined, (_request, n) => {
    if (n === 1) controller.abort();
  });
  const parsed = parseRunnableWorkflow(workflow());
  const first = await runWorkflow({
    spec: parsed,
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    signal: controller.signal,
  });
  assert.equal(first.status, 'CANCELLED');
  assert.deepEqual(
    first.nodes.map((n) => n.state),
    ['PASSED', 'READY', 'PENDING'],
  );
  const resumed = await runWorkflow({
    spec: parsed,
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    resume: first.state,
  });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(adapter.calls.length, 3);
});

test('parallel branches reserve atomically so concurrent calls cannot jointly overshoot', async () => {
  const roles = {};
  const nodes = [
    { id: 'fork', kind: 'PARALLEL' },
    { id: 'join', kind: 'AGGREGATE' },
  ];
  const edges = [];
  for (const id of ['b0', 'b1', 'b2']) {
    roles[id] = { model: 'm', instructions: 'x'.repeat(300) };
    nodes.push({ id, kind: 'MODEL', role: id });
    edges.push({ from: 'fork', to: id }, { from: id, to: 'join' });
  }
  const adapter = provider(
    { inputTokens: 100, outputTokens: 0 },
    () => new Promise((resolve) => setTimeout(resolve, 20)),
  );
  // each branch estimates ~100+ input tokens; the limit only fits two reservations at once
  const result = await run(workflow({ run: { maxTokens: 260 } }, { roles, nodes, edges }), adapter);
  const failed = result.nodes.filter((n) => n.state === 'FAILED');
  assert.equal(failed.length, 1);
  assert.equal(adapter.calls.length, 2);
  assert.equal(result.status, 'FAILED');
});

test('budget, pricing and timeout configuration is validated', () => {
  const bad = (budget, extra) => () => parseRunnableWorkflow(workflow(budget, extra));
  assert.throws(bad({ bogus: 1 }), /unknown key "bogus"/);
  assert.throws(bad({ warnAt: 0 }), /warnAt/);
  assert.throws(bad({ warnAt: 2 }), /warnAt/);
  assert.throws(bad({ run: { maxLoops: 1 } }), /unknown limit/);
  assert.throws(bad({ run: { maxTokens: 1.5 } }), /positive integer/);
  assert.throws(bad({ run: { maxCostUsd: -1 } }), /positive number/);
  assert.throws(bad({ run: { maxTokens: 'x' } }), /positive integer/);
  assert.throws(bad({ roles: { ghost: { maxTokens: 1 } } }), /unknown role ghost/);
  assert.throws(bad({ roles: { writer: { maxWallClockMs: 5 } } }), /only valid for the run scope/);
  const roleWith = (extra) => ({ roles: { writer: { model: 'm', instructions: 'W.', ...extra } } });
  assert.throws(
    bad(undefined, roleWith({ pricing: { inputPerMTokUsd: -1, outputPerMTokUsd: 0 } })),
    /non-negative number/,
  );
  assert.throws(bad(undefined, roleWith({ pricing: { inputPerMTokUsd: 1 } })), /outputPerMTokUsd/);
  assert.throws(bad(undefined, roleWith({ timeoutMs: 5 })), /between 1000 and 3600000/);
  assert.throws(bad(undefined, roleWith({ timeoutMs: 1.5e3 + 0.5 })), /between 1000/);
  const ok = parseRunnableWorkflow(
    workflow(
      { run: { maxTokens: 10, maxWallClockMs: 1000 }, warnAt: 1 },
      roleWith({ timeoutMs: 1000 }),
    ),
  );
  assert.equal(ok.budget.warnAt, 1);
  assert.equal(ok.roles.writer.timeoutMs, 1000);
  assert.equal(parseRunnableWorkflow(workflow()).budget.warnAt, 0.8);
});

test('ledger enforces provider scopes alongside run and role scopes and snapshots them', () => {
  const ledger = new BudgetLedger(
    spec({ providers: { paid: { maxTokens: 50, maxModelCalls: 2 } } }),
    () => 0,
  );
  ledger.settle(ledger.reserve('r', 20, 0, 'paid'), { tokens: 30, costUsd: 0 });
  // the free provider is unaffected by the paid provider's cap
  ledger.settle(ledger.reserve('r', 500, 0, 'free'), { tokens: 500, costUsd: 0 });
  assert.throws(() => ledger.reserve('r', 25, 0, 'paid'), /provider:paid tokens 55\/50/);
  ledger.settle(ledger.reserve('r', 1, 0, 'paid'), { tokens: 1, costUsd: 0 });
  assert.throws(() => ledger.reserve('r', 1, 0, 'paid'), /provider:paid calls 2\/2/);
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.byProvider.paid.calls, 2);
  assert.equal(snapshot.byProvider.free.tokens, 500);
  const restored = new BudgetLedger(
    spec({ providers: { paid: { maxModelCalls: 2 } } }),
    () => 0,
    snapshot,
  );
  assert.throws(() => restored.reserve('r', 1, 0, 'paid'), /provider:paid calls/);
  assert.equal(new BudgetLedger(spec({}), () => 0).snapshot().byProvider, undefined);
});

test('a provider budget caps a paid provider in a real run and falls through to its fallback only on availability', async () => {
  const roles = { writer: { bindings: ['bind-paid'], instructions: 'W.' } };
  const raw = {
    id: 'wf',
    version: '1.0.0',
    budget: { providers: { paid: { maxModelCalls: 1 } } },
    providers: { paid: { type: 'mock' } },
    bindings: { 'bind-paid': { provider: 'paid', model: 'm' } },
    roles,
    nodes: [
      { id: 'a', kind: 'MODEL', role: 'writer' },
      { id: 'b', kind: 'MODEL', role: 'writer' },
    ],
    edges: [{ from: 'a', to: 'b' }],
  };
  const adapter = provider();
  adapter.id = 'paid';
  const sink = new InMemoryEventSink();
  const result = await run(raw, adapter, { sink, providers: { paid: { adapter, remote: false } } });
  assert.equal(result.status, 'FAILED');
  assert.equal(adapter.calls.length, 1);
  assert.match(result.nodes[1].detail, /budget exhausted: provider:paid calls 1\/1/);
  assert.equal(result.state.budget.byProvider.paid.calls, 1);
  const event = sink.events.find(
    (e) => e.type === 'budget.exhausted' && e.budget?.scope === 'provider:paid',
  );
  assert.equal(event.budget.unit, 'calls');
});

test('provider budgets are validated', () => {
  const base = (providersBudget, bindings) => ({
    id: 'wf',
    version: '1.0.0',
    budget: { providers: providersBudget },
    providers: { paid: { type: 'mock' }, free: { type: 'mock' } },
    bindings: bindings ?? { 'bind-paid': { provider: 'paid', model: 'm' } },
    roles: { writer: { bindings: ['bind-paid'], instructions: 'W.' } },
    nodes: [{ id: 'a', kind: 'MODEL', role: 'writer' }],
    edges: [],
  });
  assert.equal(
    parseRunnableWorkflow(base({ paid: { maxTokens: 10 } })).budget.providers.paid.maxTokens,
    10,
  );
  assert.throws(
    () => parseRunnableWorkflow(base({ ghost: { maxTokens: 1 } })),
    /unknown provider ghost/,
  );
  assert.throws(
    () => parseRunnableWorkflow(base({ paid: { maxWallClockMs: 5 } })),
    /only valid for the run scope/,
  );
  assert.throws(
    () => parseRunnableWorkflow(base({ paid: { maxCostUsd: 1 } })),
    /every binding on provider paid to declare pricing/,
  );
  assert.throws(() => parseRunnableWorkflow(base({ free: { maxCostUsd: 1 } })), /declare pricing/);
  const priced = base(
    { paid: { maxCostUsd: 1 } },
    {
      'bind-paid': {
        provider: 'paid',
        model: 'm',
        pricing: { inputPerMTokUsd: 1, outputPerMTokUsd: 2 },
      },
    },
  );
  assert.equal(parseRunnableWorkflow(priced).budget.providers.paid.maxCostUsd, 1);
});
