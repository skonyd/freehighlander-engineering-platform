import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  MockProviderAdapter,
  StructuredOutputError,
  VERDICT_SCHEMA,
  parseRunnableWorkflow,
  parseSchemaLite,
  parseStructuredReply,
  recordOperatorDecision,
  buildNodeApprovalRequest,
  runWorkflow,
  validateAgainstSchema,
  withDecision,
} from '../dist/index.js';

const dataPolicy = parseDataPolicyYaml(
  await readFile(
    fileURLToPath(new URL('../../../.freehighlander/data-policy.yaml', import.meta.url)),
    'utf8',
  ),
);

const raw = (output, extra = {}) => ({
  id: 'wf',
  version: '1.0.0',
  riskTier: 'HIGH',
  roles: {
    coder: { model: 'm', instructions: 'Write code.' },
    reviewer: { model: 'reviewer-model', instructions: 'Review.', ...(output ? { output } : {}) },
  },
  nodes: [
    { id: 'code', kind: 'MODEL', role: 'coder' },
    { id: 'review', kind: 'MODEL', role: 'reviewer' },
    { id: 'after', kind: 'MODEL', role: 'coder' },
  ],
  edges: [
    { from: 'code', to: 'review' },
    { from: 'review', to: 'after' },
  ],
  ...extra,
});

const scripted = (replies, id = 'mock') => {
  const calls = [];
  return {
    calls,
    adapter: {
      id,
      capabilities: () => new Set(),
      health: async () => ({ available: true }),
      invoke: async (request) => {
        calls.push(request);
        const next =
          typeof replies === 'function'
            ? replies(request, calls.length)
            : replies[calls.length - 1];
        return {
          output: next ?? 'plain',
          model: request.model,
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    },
  };
};

const run = (spec, provider, extra = {}) =>
  runWorkflow({
    spec: parseRunnableWorkflow(spec),
    task: 't',
    provider: provider.adapter ?? provider,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    ...extra,
  });

test('verdict PASS continues; the verdict is validated, normalized and stored as the node output', async () => {
  const result = await run(raw({ type: 'verdict' }), new MockProviderAdapter());
  assert.equal(result.status, 'COMPLETED');
  const stored = JSON.parse(result.state.outputs.review);
  assert.equal(stored.verdict, 'PASS');
  assert.deepEqual(stored.reasons, ['mock PASS']);
});

test('verdict FAIL fails the node and blocks successors without advancing any fallback', async () => {
  const provider = new MockProviderAdapter('mock', undefined, 'FAIL');
  const result = await run(raw({ type: 'verdict' }), provider);
  assert.equal(result.status, 'FAILED');
  const states = Object.fromEntries(result.nodes.map((node) => [node.nodeId, node.state]));
  assert.deepEqual(states, { after: 'BLOCKED', code: 'PASSED', review: 'FAILED' });
  assert.match(
    result.nodes.find((node) => node.nodeId === 'review').detail,
    /verdict FAIL: mock FAIL/,
  );
});

test('verdict NEEDS_HUMAN escalates to a human whose decision resumes the run', async () => {
  const provider = new MockProviderAdapter('mock', undefined, 'NEEDS_HUMAN');
  const spec = parseRunnableWorkflow(raw({ type: 'verdict' }));
  const sink = new InMemoryEventSink();
  const first = await runWorkflow({ spec, task: 't', provider, sink, dataPolicy, remote: false });
  assert.equal(first.status, 'HUMAN_REQUIRED');
  assert.equal(first.state.states.review, 'HUMAN_REQUIRED');
  const event = sink.events.find((entry) => entry.type === 'human.required');
  assert.equal(event.payload.reason, 'verdict_needs_human');

  const request = buildNodeApprovalRequest({
    runId: first.state.runId,
    workflowHash: first.state.workflowHash,
    bindingPlanHashes: first.state.bindingPlanHashes,
    riskTier: spec.riskTier,
    nodeId: 'review',
    upstream: [
      { id: 'code', text: first.state.outputs.code },
      { id: 'review', text: first.state.outputs.review },
    ],
  });
  assert.equal(request.requestHash, first.state.pendingHuman.review.requestHash);
  const decision = recordOperatorDecision(request, 'ozgur', 'APPROVE');
  const resumed = await runWorkflow({
    spec,
    task: 't',
    provider,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    resume: withDecision(first.state, 'review', decision),
  });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(
    JSON.parse(resumed.state.outputs.review).verdict,
    'NEEDS_HUMAN',
    'verdict output is preserved',
  );
});

test('malformed output is repaired once with the same model, then accepted', async () => {
  const good = JSON.stringify({ verdict: 'PASS', reasons: ['ok'] });
  const provider = scripted((request, n) =>
    request.logicalRole === 'reviewer' ? (n === 2 ? 'not json' : good) : 'code',
  );
  const sink = new InMemoryEventSink();
  const result = await run(raw({ type: 'verdict' }), provider, { sink });
  assert.equal(result.status, 'COMPLETED');
  const reviewerCalls = provider.calls.filter((call) => call.logicalRole === 'reviewer');
  assert.equal(reviewerCalls.length, 2);
  assert.match(reviewerCalls[1].input, /previous reply was invalid/);
  assert.doesNotMatch(reviewerCalls[1].input, /not json/, 'the invalid reply is never echoed back');
  const completed = sink.events.find(
    (e) => e.type === 'model.call.completed' && e.payload.repairs === 1,
  );
  assert.equal(completed.usage.inputTokens, 20, 'usage is summed across repairs');
});

test('persistently malformed output fails the node and never falls back to another model', async () => {
  const provider = scripted(() => '{"verdict":"MAYBE","reasons":[]}');
  const result = await run(raw({ type: 'verdict', repairAttempts: 1 }), provider);
  assert.equal(result.status, 'FAILED');
  assert.match(result.nodes.find((n) => n.nodeId === 'review').detail, /invalid after 1 repair/);

  const strict = scripted(() => 'nope');
  await run(raw({ type: 'verdict', repairAttempts: 0 }), strict);
  assert.equal(strict.calls.filter((c) => c.logicalRole === 'reviewer').length, 1);
});

test('json output validates against the declared schema and exposes the contract in the prompt', async () => {
  const schema = {
    type: 'object',
    properties: {
      files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      risk: { type: 'integer', minimum: 0, maximum: 5 },
    },
    required: ['files', 'risk'],
  };
  const ok = scripted((request) =>
    request.logicalRole === 'reviewer' ? '```json\n{"files":["a.ts"],"risk":2}\n```' : 'code',
  );
  const result = await run(raw({ type: 'json', schema }), ok);
  assert.equal(result.status, 'COMPLETED');
  assert.match(ok.calls.find((c) => c.logicalRole === 'reviewer').input, /FH_OUTPUT_SCHEMA:/);
  assert.deepEqual(JSON.parse(result.state.outputs.review), { files: ['a.ts'], risk: 2 });

  const offline = await run(raw({ type: 'json', schema }), new MockProviderAdapter());
  assert.equal(offline.status, 'COMPLETED');

  const bad = scripted((request) =>
    request.logicalRole === 'reviewer' ? '{"files":[],"risk":9}' : 'code',
  );
  assert.equal((await run(raw({ type: 'json', schema, repairAttempts: 0 }), bad)).status, 'FAILED');
});

test('schema validator and parser are strict', () => {
  const schema = parseSchemaLite({
    type: 'object',
    properties: {
      n: { type: 'number', minimum: 1 },
      s: { type: 'string', maxLength: 3, enum: ['ab', 'cd'] },
      ok: { type: 'boolean' },
      z: { type: 'null' },
    },
    required: ['n'],
  });
  assert.deepEqual(validateAgainstSchema({ n: 2, s: 'ab', ok: true, z: null }, schema), []);
  assert.match(validateAgainstSchema({ n: 0 }, schema)[0], /below minimum/);
  assert.match(validateAgainstSchema({}, schema)[0], /missing required property "n"/);
  assert.match(validateAgainstSchema({ n: 2, extra: 1 }, schema)[0], /unexpected property "extra"/);
  assert.match(validateAgainstSchema({ n: 2, s: 'zz' }, schema)[0], /not one of/);
  assert.match(validateAgainstSchema({ n: 'x' }, schema).join(), /expected number, got string/);
  assert.match(validateAgainstSchema({ n: 2, s: 'abcd', ok: 1 }, schema).join(), /longer than 3/);
  assert.equal(
    validateAgainstSchema(
      [1, 2, 3],
      parseSchemaLite({ type: 'array', items: { type: 'integer' }, minItems: 4, maxItems: 5 }),
    ).length,
    1,
  );
  assert.match(
    validateAgainstSchema([1, 2, 3, 4, 5, 6], parseSchemaLite({ type: 'array', maxItems: 5 }))[0],
    /more than 5/,
  );
  assert.match(
    validateAgainstSchema(1.5, parseSchemaLite({ type: 'integer' }))[0],
    /expected integer/,
  );
  assert.match(
    validateAgainstSchema(10, parseSchemaLite({ type: 'number', maximum: 5 }))[0],
    /above maximum/,
  );
  assert.match(
    validateAgainstSchema('a', parseSchemaLite({ type: 'string', minLength: 2 }))[0],
    /shorter than 2/,
  );
  assert.equal(
    validateAgainstSchema(
      { extra: 1 },
      parseSchemaLite({ type: 'object', additionalProperties: true }),
    ).length,
    0,
  );

  assert.equal(
    parseStructuredReply(' {"verdict":"PASS","reasons":["x"]} ', VERDICT_SCHEMA).ok,
    true,
  );
  assert.equal(
    parseStructuredReply('Sure! {"verdict":"PASS","reasons":["x"]}', VERDICT_SCHEMA).ok,
    false,
  );
  assert.equal(
    parseStructuredReply('```json\n{"verdict":"PASS","reasons":["x"]}\n```', VERDICT_SCHEMA).ok,
    true,
  );
  assert.equal(parseStructuredReply('x'.repeat(300_000), VERDICT_SCHEMA).ok, false);
  const many = validateAgainstSchema(
    Array.from({ length: 50 }, () => 1),
    parseSchemaLite({ type: 'array', items: { type: 'string' } }),
  );
  assert.equal(many.length, 10, 'error list is bounded');
  assert.ok(new StructuredOutputError(['a'], 0).message.includes('invalid'));
});

test('schemas outside the supported subset are rejected when the workflow loads', () => {
  const bad = (schema) => () => parseRunnableWorkflow(raw({ type: 'json', schema }));
  assert.throws(bad({ type: 'object', pattern: '^x$' }), /unsupported keyword "pattern"/);
  assert.throws(bad({ type: 'object', $ref: '#/x' }), /unsupported keyword/);
  assert.throws(bad({ type: 'weird' }), /type must be one of/);
  assert.throws(bad('x'), /must be an object/);
  assert.throws(bad({ type: 'string', properties: {} }), /requires type object/);
  assert.throws(bad({ type: 'object', properties: 'x' }), /properties must be an object/);
  assert.throws(bad({ type: 'object', required: ['a'] }), /unknown property "a"/);
  assert.throws(bad({ type: 'object', required: 'a' }), /array of strings/);
  assert.throws(bad({ type: 'object', additionalProperties: 'no' }), /boolean/);
  assert.throws(bad({ type: 'string', items: { type: 'string' } }), /requires type array/);
  assert.throws(bad({ type: 'string', enum: [] }), /non-empty array/);
  assert.throws(bad({ type: 'string', minLength: -1 }), /non-negative integer/);
  assert.throws(bad({ type: 'number', minimum: 'a' }), /finite number/);
  let deep = { type: 'string' };
  for (let i = 0; i < 12; i += 1) deep = { type: 'array', items: deep };
  assert.throws(bad(deep), /nested too deeply/);
  assert.throws(() => parseRunnableWorkflow(raw({ type: 'json' })), /schema must be an object/);
  assert.throws(
    () => parseRunnableWorkflow(raw({ type: 'xml' })),
    /must be text, verdict, changes or json/,
  );
  assert.throws(
    () => parseRunnableWorkflow(raw({ type: 'verdict', repairAttempts: 9 })),
    /between 0 and 3/,
  );
  assert.equal(parseRunnableWorkflow(raw({ type: 'text' })).roles.reviewer.output.type, 'text');
  assert.throws(
    () =>
      parseRunnableWorkflow(
        raw({ type: 'verdict' }, { providers: { prov: { type: 'mock', mockVerdict: 'MAYBE' } } }),
      ),
    /mockVerdict/,
  );
});

test('artifact write failures are runtime errors, not provider failures', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fh-art-'));
  try {
    const blocker = path.join(dir, 'file');
    await writeFile(blocker, 'x', 'utf8');
    await assert.rejects(
      run(raw(undefined), new MockProviderAdapter(), { artifactDir: blocker }),
      /ENOTDIR|EEXIST|not a directory/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
