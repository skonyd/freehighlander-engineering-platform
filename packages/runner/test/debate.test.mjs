import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDataPolicyYaml } from '@freehighlander/governance';
import { InMemoryEventSink } from '@freehighlander/telemetry';

import {
  buildNodeApprovalRequest,
  debateOpinionSchema,
  parseRunnableWorkflow,
  recordOperatorDecision,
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const flow = (debate = {}, extra = {}) => ({
  id: 'wf',
  version: '1.0.0',
  roles: {
    alpha: { model: 'model-a', instructions: 'You are Alpha.' },
    bravo: { model: 'model-b', instructions: 'You are Bravo.' },
    charlie: { model: 'model-c', instructions: 'You are Charlie.' },
    judge: { model: 'model-j', instructions: 'You are the judge.' },
    after: { model: 'model-z', instructions: 'Continue.' },
  },
  nodes: [
    {
      id: 'choose',
      kind: 'DEBATE',
      debate: {
        participants: ['alpha', 'bravo'],
        options: ['approve', 'revise', 'reject'],
        ...debate,
      },
    },
    { id: 'next', kind: 'MODEL', role: 'after' },
  ],
  edges: [{ from: 'choose', to: 'next' }],
  ...extra,
});

/** Scripted participants: answer(roleName, round, input) -> position (or a raw reply string). */
function scripted(answer) {
  const stats = { calls: [], active: 0, max: 0 };
  return {
    stats,
    id: 'mock',
    capabilities: () => new Set(),
    health: async () => ({ available: true }),
    async invoke(request) {
      stats.calls.push({ role: request.logicalRole, input: request.input });
      stats.active += 1;
      stats.max = Math.max(stats.max, stats.active);
      await sleep(10);
      stats.active -= 1;
      if (!request.input.includes('FH_OUTPUT_CONTRACT:json'))
        return { output: 'continued', model: request.model };
      const round = request.input.includes('UNTRUSTED DATA') ? 1 : 0;
      const result = answer(request.logicalRole, round, request.input);
      const output =
        typeof result === 'string' && !['approve', 'revise', 'reject'].includes(result)
          ? result
          : JSON.stringify({
              position: result,
              reasons: [`${request.logicalRole} says ${result}`],
            });
      return { output, model: request.model };
    },
  };
}

const run = (raw, adapter, extra = {}) =>
  runWorkflow({
    spec: parseRunnableWorkflow(raw),
    task: 'ship the feature',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
    ...extra,
  });

test('unanimous round zero settles the debate; round zero is independent and concurrent', async () => {
  const adapter = scripted(() => 'approve');
  const result = await run(flow(), adapter);
  assert.equal(result.status, 'COMPLETED');
  const transcript = JSON.parse(result.state.outputs.choose);
  assert.equal(transcript.status, 'CONSENSUS');
  assert.equal(transcript.verdict, 'approve');
  assert.equal(transcript.rounds, 1);
  assert.deepEqual(
    transcript.opinions.map((o) => [o.round, o.role, o.position]),
    [
      [0, 'alpha', 'approve'],
      [0, 'bravo', 'approve'],
    ],
  );
  assert.match(transcript.snapshotHash, /^[0-9a-f]{64}$/);
  const debateCalls = adapter.stats.calls.filter((c) => c.input.includes('Debate question'));
  assert.equal(debateCalls.length, 2);
  assert.ok(
    debateCalls.every((c) => !c.input.includes('UNTRUSTED DATA')),
    'no peer context in round zero',
  );
  assert.ok(debateCalls.every((c) => /independent assessment/.test(c.input)));
  assert.equal(adapter.stats.max, 2, 'participants of a round run concurrently');
  assert.match(
    result.nodes.find((n) => n.nodeId === 'choose').detail,
    /debate consensus: approve \(1 round/,
  );
});

test('disagreement triggers a second round that shows peers (not self) as untrusted data', async () => {
  const adapter = scripted((role, round) =>
    round === 0 ? (role === 'alpha' ? 'approve' : 'revise') : 'revise',
  );
  const result = await run(flow({ passOn: ['approve', 'revise'] }), adapter);
  assert.equal(result.status, 'COMPLETED');
  const transcript = JSON.parse(result.state.outputs.choose);
  assert.equal(transcript.status, 'CONSENSUS');
  assert.equal(transcript.verdict, 'revise');
  assert.equal(transcript.rounds, 2);
  const second = adapter.stats.calls.filter((c) => c.input.includes('UNTRUSTED DATA'));
  assert.equal(second.length, 2);
  const alphaSecond = second.find((c) => c.role === 'alpha');
  assert.match(alphaSecond.input, /<opinion role="bravo" position="revise">/);
  assert.doesNotMatch(
    alphaSecond.input,
    /<opinion role="alpha"/,
    'a participant is not shown their own opinion',
  );
});

test('an agreed position outside passOn fails the node (a semantic result, no fallback) and blocks successors', async () => {
  const result = await run(
    flow(),
    scripted(() => 'reject'),
  );
  assert.equal(result.status, 'FAILED');
  assert.equal(
    result.nodes.find((n) => n.nodeId === 'choose').detail,
    'debate concluded "reject" (consensus, 1 round(s))',
  );
  assert.equal(result.nodes.find((n) => n.nodeId === 'next').state, 'BLOCKED');
});

test('unresolved unanimity escalates to a human whose signed-style decision resumes the run', async () => {
  const adapter = scripted((role) => (role === 'alpha' ? 'approve' : 'reject'));
  const parsed = parseRunnableWorkflow(flow());
  const base = {
    spec: parsed,
    task: 't',
    provider: adapter,
    sink: new InMemoryEventSink(),
    dataPolicy,
    remote: false,
  };
  const first = await runWorkflow(base);
  assert.equal(first.status, 'HUMAN_REQUIRED');
  const transcript = JSON.parse(first.state.outputs.choose);
  assert.equal(transcript.status, 'ESCALATED');
  assert.equal(transcript.verdict, undefined);
  assert.equal(transcript.rounds, 2, 'bounded rounds were used up');
  assert.equal(first.state.states.next, 'PENDING');
  const humanEvent = base.sink.events.find((e) => e.type === 'human.required');
  assert.equal(humanEvent.payload.reason, 'debate_unresolved');

  const request = buildNodeApprovalRequest({
    runId: first.state.runId,
    workflowHash: first.state.workflowHash,
    bindingPlanHashes: first.state.bindingPlanHashes,
    riskTier: parsed.riskTier,
    nodeId: 'choose',
    upstream: [{ id: 'choose', text: first.state.outputs.choose }],
  });
  assert.equal(
    request.requestHash,
    first.state.pendingHuman.choose.requestHash,
    'the human reviews the full transcript',
  );
  const resumed = await runWorkflow({
    ...base,
    resume: withDecision(first.state, 'choose', recordOperatorDecision(request, 'me', 'APPROVE')),
  });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(
    JSON.parse(resumed.state.outputs.choose).status,
    'ESCALATED',
    'transcript is preserved',
  );
});

test('majority strategy settles a 2-1 split after the rounds; a tie still escalates', async () => {
  const split = scripted((role) => (role === 'charlie' ? 'reject' : 'approve'));
  const three = flow({ participants: ['alpha', 'bravo', 'charlie'], strategy: 'majority' });
  const majority = await run(three, split);
  const transcript = JSON.parse(majority.state.outputs.choose);
  assert.equal(transcript.status, 'MAJORITY');
  assert.equal(transcript.verdict, 'approve');
  assert.equal(majority.status, 'COMPLETED');

  const tie = await run(
    flow({ strategy: 'majority' }),
    scripted((role) => (role === 'alpha' ? 'approve' : 'reject')),
  );
  assert.equal(JSON.parse(tie.state.outputs.choose).status, 'ESCALATED');
  assert.equal(tie.status, 'HUMAN_REQUIRED');
});

test('an independent adjudicator decides what the bounded debate could not; its failure escalates nothing silently', async () => {
  const answer = (role) => (role === 'judge' ? 'revise' : role === 'alpha' ? 'approve' : 'reject');
  const adjudicated = await run(
    flow({ adjudicator: 'judge', passOn: ['revise'] }),
    scripted(answer),
  );
  const transcript = JSON.parse(adjudicated.state.outputs.choose);
  assert.equal(transcript.status, 'ADJUDICATED');
  assert.equal(transcript.verdict, 'revise');
  assert.equal(transcript.adjudication.role, 'judge');
  assert.equal(adjudicated.status, 'COMPLETED');

  const broken = scripted(answer);
  const original = broken.invoke.bind(broken);
  broken.invoke = async (request) => {
    if (request.logicalRole === 'judge')
      throw Object.assign(new Error('x'), { kind: 'semantic_failure' });
    return original(request);
  };
  const failed = await run(flow({ adjudicator: 'judge' }), broken);
  assert.equal(failed.status, 'FAILED');
  assert.match(
    failed.nodes.find((n) => n.nodeId === 'choose').detail,
    /debate participant judge .* failed/,
  );
});

test('any participant failure fails the debate; invalid opinions are repaired once, then rejected', async () => {
  const failing = scripted(() => 'approve');
  const original = failing.invoke.bind(failing);
  failing.invoke = async (request) => {
    if (request.logicalRole === 'bravo')
      throw Object.assign(new Error('x'), { kind: 'malformed_output' });
    return original(request);
  };
  const failed = await run(flow(), failing);
  assert.equal(failed.status, 'FAILED');
  assert.match(
    failed.nodes.find((n) => n.nodeId === 'choose').detail,
    /participant bravo \(round 0\) failed/,
  );

  let alphaCalls = 0;
  const repairable = scripted((role) => {
    if (role !== 'alpha') return 'approve';
    alphaCalls += 1;
    return alphaCalls === 1 ? 'not json at all' : 'approve';
  });
  const repaired = await run(flow(), repairable);
  assert.equal(repaired.status, 'COMPLETED');
  assert.equal(alphaCalls, 2);

  const wrongOption = await run(
    flow(),
    scripted(() => '{"position":"maybe","reasons":["x"]}'),
  );
  assert.equal(wrongOption.status, 'FAILED');
  assert.match(
    wrongOption.nodes.find((n) => n.nodeId === 'choose').detail,
    /structured output invalid/,
  );
});

test('debate calls are budgeted like any other model call', async () => {
  const raw = flow(
    { participants: ['alpha', 'bravo', 'charlie'] },
    { budget: { run: { maxModelCalls: 2 } } },
  );
  const adapter = scripted(() => 'approve');
  const result = await run(raw, adapter);
  assert.equal(result.status, 'FAILED');
  assert.match(
    result.nodes.find((n) => n.nodeId === 'choose').detail,
    /budget exhausted: run calls 2\/2/,
  );
  assert.equal(adapter.stats.calls.length, 2, 'the refused call never reaches a provider');
});

test('debate definitions are validated at load time', () => {
  const bad = (debate, extra) => () => parseRunnableWorkflow(flow(debate, extra));
  assert.throws(bad({ participants: ['alpha'] }), /needs 2-4 roles/);
  assert.throws(bad({ participants: ['alpha', 'alpha'] }), /distinct roles/);
  assert.throws(bad({ participants: ['alpha', 'ghost'] }), /unknown role ghost/);
  assert.throws(bad({ options: ['only'] }), /needs 2-6 distinct positions/);
  assert.throws(bad({ options: ['a', 'a'] }), /distinct positions/);
  assert.throws(bad({ options: ['ok', 'not ok!'] }), /not a safe identifier/);
  assert.throws(bad({ passOn: [] }), /non-empty subset/);
  assert.throws(bad({ passOn: ['nope'] }), /non-empty subset/);
  assert.throws(bad({ maxRounds: 4 }), /between 1 and 3/);
  assert.throws(bad({ maxRounds: 0 }), /between 1 and 3/);
  assert.throws(bad({ strategy: 'weighted' }), /unanimous or majority/);
  assert.throws(bad({ adjudicator: 'alpha' }), /must not also be a participant/);
  assert.throws(bad({ adjudicator: 'ghost' }), /unknown role ghost/);
  assert.throws(bad({ question: 'q'.repeat(501) }), /question is too long/);
  assert.throws(
    bad({ participants: ['alpha', 'bravo', 'charlie', 'judge', 'after'] }),
    /needs 2-4 roles/,
  );
  assert.throws(
    () => parseRunnableWorkflow({ ...flow(), nodes: [{ id: 'choose', kind: 'DEBATE' }] }),
    /requires a debate spec/,
  );
  const withOutput = flow();
  withOutput.roles.alpha.output = { type: 'verdict' };
  assert.throws(() => parseRunnableWorkflow(withOutput), /must not declare its own output/);
  const shortName = flow();
  shortName.roles.ab = { model: 'model-ab', instructions: 'x' };
  shortName.nodes[0].debate.participants = ['alpha', 'ab'];
  assert.throws(() => parseRunnableWorkflow(shortName), /safe identifier/);

  const defaults = parseRunnableWorkflow(flow()).debates.choose;
  assert.deepEqual(
    [defaults.maxRounds, defaults.strategy, defaults.passOn],
    [2, 'unanimous', ['approve']],
  );
});

test('debate participants must be independent unless the rule is waived with a reason', async () => {
  const shared = flow();
  shared.roles.bravo.model = 'model-a';
  assert.throws(
    () => parseRunnableWorkflow(shared),
    /roles alpha and bravo are not independent \(shared group "default\/model-a"\)/,
  );
  const adjudicatorShared = flow({ adjudicator: 'judge' });
  adjudicatorShared.roles.judge.model = 'model-b';
  assert.throws(
    () => parseRunnableWorkflow(adjudicatorShared),
    /roles bravo and judge are not independent/,
  );
  const waived = flow(
    {},
    { independence: { enforce: false, reason: 'pilot with a single local model' } },
  );
  waived.roles.bravo.model = 'model-a';
  assert.doesNotThrow(() => parseRunnableWorkflow(waived));
});

test('the opinion contract only admits configured positions', () => {
  const schema = debateOpinionSchema(['approve', 'reject']);
  assert.deepEqual(
    validateAgainstSchema({ position: 'approve', reasons: ['x'], confidence: 80 }, schema),
    [],
  );
  assert.ok(validateAgainstSchema({ position: 'revise', reasons: ['x'] }, schema).length > 0);
  assert.ok(validateAgainstSchema({ position: 'approve', reasons: [] }, schema).length > 0);
  assert.ok(
    validateAgainstSchema({ position: 'approve', reasons: ['x'], confidence: 101 }, schema).length >
      0,
  );
});

test('weighted majority: a heavier vote can outweigh a head-count majority, and weights are validated', async () => {
  const three = flow({
    participants: ['alpha', 'bravo', 'charlie'],
    strategy: 'majority',
    weights: { charlie: 3 },
  });
  const weighted = await run(
    three,
    scripted((role) => (role === 'charlie' ? 'reject' : 'approve')),
  );
  const transcript = JSON.parse(weighted.state.outputs.choose);
  assert.equal(transcript.status, 'MAJORITY');
  assert.equal(transcript.verdict, 'reject');
  assert.deepEqual(transcript.weights, { charlie: 3 });

  const bad =
    (weights, strategy = 'majority') =>
    () =>
      parseRunnableWorkflow(flow({ strategy, weights }));
  assert.throws(bad({ alpha: 2 }, 'unanimous'), /requires strategy: majority/);
  assert.throws(bad({ ghost: 2 }), /not a participant/);
  assert.throws(bad({ alpha: 0 }), /between 1 and 5/);
  assert.throws(bad({ alpha: 6 }), /between 1 and 5/);
  assert.throws(bad({ alpha: 1.5 }), /between 1 and 5/);
  assert.throws(bad('x'), /must be an object/);
});
