import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import { MockProviderAdapter, parseRunnableWorkflow, runWorkflow } from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const base = (overrides = {}) => ({
  id: 'wf',
  version: '1.0.0',
  providers: { strong: { type: 'mock' }, cheap: { type: 'mock' } },
  bindings: {
    'plan-strong': { provider: 'strong', model: 'big' },
    'code-cheap': { provider: 'cheap', model: 'small' },
    'review-strong': { provider: 'strong', model: 'big' },
    'review-cheap': { provider: 'cheap', model: 'small' },
    'review-big2': { provider: 'strong', model: 'other-big' },
  },
  roles: {
    planner: { bindings: ['plan-strong'], instructions: 'Plan.' },
    coder: { bindings: ['code-cheap'], instructions: 'Code.', output: { type: 'changes' } },
    reviewer: { bindings: ['review-strong'], instructions: 'Review.', output: { type: 'verdict' } },
  },
  nodes: [
    { id: 'plan', kind: 'MODEL', role: 'planner' },
    { id: 'code', kind: 'MODEL', role: 'coder' },
    { id: 'review', kind: 'MODEL', role: 'reviewer' },
  ],
  edges: [
    { from: 'plan', to: 'code' },
    { from: 'code', to: 'review' },
  ],
  ...overrides,
});

test('a strong planner may also review: only producers of the reviewed output must be independent', () => {
  assert.equal(parseRunnableWorkflow(base()).independence.enforce, true);
});

test('a reviewer sharing provider/model with its direct producer is rejected', () => {
  const raw = base();
  raw.roles.reviewer.bindings = ['review-cheap'];
  assert.throws(
    () => parseRunnableWorkflow(raw),
    /reviewer node review is not independent from producer node code \(shared group "cheap\/small"\)/,
  );
});

test('two bindings of the same model are not independent; distinct models are', () => {
  const same = base();
  same.bindings['review-cheap'] = { provider: 'cheap', model: 'small' };
  same.roles.reviewer.bindings = ['review-cheap'];
  assert.throws(() => parseRunnableWorkflow(same), /not independent/);
  const different = base();
  different.roles.reviewer.bindings = ['review-big2'];
  assert.doesNotThrow(() => parseRunnableWorkflow(different));
});

test('an explicit independenceGroup overrides the provider/model default', () => {
  const raw = base();
  raw.bindings['review-cheap'] = {
    provider: 'cheap',
    model: 'small',
    independenceGroup: 'audit-team',
  };
  raw.bindings['code-cheap'] = { provider: 'cheap', model: 'small', independenceGroup: 'dev-team' };
  raw.roles.reviewer.bindings = ['review-cheap'];
  assert.doesNotThrow(() => parseRunnableWorkflow(raw));
  raw.bindings['review-cheap'].independenceGroup = 'dev-team';
  assert.throws(() => parseRunnableWorkflow(raw), /shared group "dev-team"/);
});

test('fallback candidates count: an outage cannot silently collapse independence', () => {
  const raw = base();
  raw.roles.reviewer.bindings = ['review-big2', 'review-cheap'];
  assert.throws(() => parseRunnableWorkflow(raw), /shared group "cheap\/small"/);
});

test('direct-model roles are compared by model, and ancestors that write changes are producers too', () => {
  const raw = {
    id: 'wf',
    version: '1.0.0',
    roles: {
      coder: { model: 'm1', instructions: 'Code.', output: { type: 'changes' } },
      checker: { model: 'm2', instructions: 'Check.' },
      reviewer: { model: 'm1', instructions: 'Review.', output: { type: 'verdict' } },
    },
    nodes: [
      { id: 'code', kind: 'MODEL', role: 'coder' },
      { id: 'check', kind: 'MODEL', role: 'checker' },
      { id: 'review', kind: 'MODEL', role: 'reviewer' },
    ],
    edges: [
      { from: 'code', to: 'check' },
      { from: 'check', to: 'review' },
    ],
  };
  assert.throws(() => parseRunnableWorkflow(raw), /not independent from producer node code/);
  raw.roles.reviewer.model = 'm3';
  assert.doesNotThrow(() => parseRunnableWorkflow(raw));
});

test('the rule can be waived only with a recorded reason', async () => {
  const raw = base();
  raw.roles.reviewer.bindings = ['review-cheap'];
  assert.throws(
    () => parseRunnableWorkflow({ ...raw, independence: { enforce: false } }),
    /independence\.reason/,
  );
  assert.throws(
    () => parseRunnableWorkflow({ ...raw, independence: { enforce: false, reason: 'short' } }),
    /at least 10/,
  );
  assert.throws(
    () => parseRunnableWorkflow({ ...raw, independence: { enforce: 'no' } }),
    /boolean/,
  );
  assert.throws(
    () => parseRunnableWorkflow({ ...raw, independence: { enforce: true, extra: 1 } }),
    /unknown key/,
  );
  assert.equal(
    parseRunnableWorkflow({ ...base(), independence: { enforce: true } }).independence.enforce,
    true,
  );

  const waived = parseRunnableWorkflow({
    ...raw,
    independence: { enforce: false, reason: 'single local model available during the pilot' },
  });
  assert.equal(waived.independence.enforce, false);
  const sink = new InMemoryEventSink();
  const result = await runWorkflow({
    spec: waived,
    task: 't',
    provider: new MockProviderAdapter(),
    providers: {
      strong: { adapter: new MockProviderAdapter('strong'), remote: false },
      cheap: { adapter: new MockProviderAdapter('cheap'), remote: false },
    },
    sink,
    dataPolicy,
    remote: false,
  });
  assert.equal(result.status, 'COMPLETED');
  const started = sink.events.find((event) => event.type === 'run.started');
  assert.equal(started.payload.independence, 'WAIVED');
  assert.match(started.payload.independenceWaiverReason, /single local model/);

  const enforcedRun = new InMemoryEventSink();
  await runWorkflow({
    spec: parseRunnableWorkflow(base()),
    task: 't',
    provider: new MockProviderAdapter(),
    providers: {
      strong: { adapter: new MockProviderAdapter('strong'), remote: false },
      cheap: { adapter: new MockProviderAdapter('cheap'), remote: false },
    },
    sink: enforcedRun,
    dataPolicy,
    remote: false,
  });
  assert.equal(
    enforcedRun.events.find((e) => e.type === 'run.started').payload.independence,
    'ENFORCED',
  );
});
