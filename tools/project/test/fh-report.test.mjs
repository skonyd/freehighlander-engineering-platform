import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { executeFhReport, formatReport } from '../lib/fh-report.mjs';
import { executeFhRun, parseFhRunArgs } from '../lib/fh-run.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const WORKFLOW = `
id: report-demo
version: 1.0.0
classification: PUBLIC
providers:
  alpha: { type: mock }
bindings:
  plan-alpha: { provider: alpha, model: m1 }
roles:
  planner: { bindings: [plan-alpha], instructions: Plan it. }
nodes:
  - { id: plan, kind: MODEL, role: planner }
  - { id: code, kind: MODEL, role: planner }
edges:
  - { from: plan, to: code }
`;

const call = (runId, nodeId, usage, extra = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    type: 'model.call.completed',
    timestamp: new Date().toISOString(),
    runId,
    node: { id: nodeId, type: 'MODEL' },
    model: { provider: 'codex-sub', model: 'default' },
    execution: { status: 'SUCCEEDED', durationMs: 4000 },
    usage,
    payload: { nodeId, repairs: extra.repairs ?? 0 },
  });

test('report attributes tokens per node, names the dominant node and the levers', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'fh-report-'));
  try {
    await mkdir(path.join(root, '.freehighlander'), { recursive: true });
    await cp(
      path.join(repo, '.freehighlander', 'data-policy.yaml'),
      path.join(root, '.freehighlander', 'data-policy.yaml'),
    );
    const file = path.join(root, 'wf.yaml');
    await writeFile(file, WORKFLOW);
    const { result } = await executeFhRun({ parsed: parseFhRunArgs([file, '--task', 'x']), root });
    const events = path.join(root, '.freehighlander', 'runtime', 'events.jsonl');
    // synthetic usage on top of the real run's events: `code` dominates, `plan` needed a repair
    await appendFile(
      events,
      `${call(result.runId, 'code', { inputTokens: 900, cachedInputTokens: 800, outputTokens: 100, totalTokens: 1000 })}\n` +
        `${call(result.runId, 'plan', { inputTokens: 90, cachedInputTokens: 0, outputTokens: 10, totalTokens: 100 }, { repairs: 2 })}\n` +
        `${JSON.stringify({ schemaVersion: 1, type: 'context.packet.built', timestamp: new Date().toISOString(), runId: result.runId, node: { id: 'code', type: 'MODEL' }, payload: { nodeId: 'code', kind: 'repo-worktree-write', files: 12, bytes: 3400 } })}\n` +
        `${call('someone-else', 'code', { totalTokens: 999999 })}\n`,
    );
    const report = await executeFhReport({
      parsed: { command: 'report', runId: result.runId },
      root,
    });
    const code = report.nodes.find((n) => n.nodeId === 'code');
    const plan = report.nodes.find((n) => n.nodeId === 'plan');
    assert.ok(code.totalTokens >= 1000 && plan.totalTokens >= 100);
    assert.ok(code.share > plan.share, 'ordered by cost');
    assert.equal(report.nodes[0].nodeId, 'code');
    assert.ok(report.totalTokens < 999999, 'other runs are not counted');
    assert.deepEqual(code.context, [{ kind: 'repo-worktree-write', files: 12, bytes: 3400 }]);
    assert.ok(report.hints.some((h) => /plan needed 2 output repair/.test(h)));
    assert.ok(
      report.hints.some((h) =>
        /code: 89% of input tokens were cache reads|code: \d+% of input tokens were cache reads/.test(
          h,
        ),
      ),
    );
    const text = formatReport(report);
    assert.match(text, /run .*: \d+ tokens over \d+ model call/);
    assert.match(text, /context: repo-worktree-write 12 file\(s\) 3400 bytes/);
    // a run without events still reports (empty), instead of failing
    await rm(events);
    const empty = await executeFhReport({
      parsed: { command: 'report', runId: result.runId },
      root,
    });
    assert.equal(empty.totalTokens, 0);
    assert.equal(formatReport(empty).includes('hints:'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('report arguments are parsed like the other audit commands', () => {
  const parsed = parseFhRunArgs(['report', 'run-12345678', '--json']);
  assert.deepEqual([parsed.command, parsed.runId, parsed.json], ['report', 'run-12345678', true]);
  assert.throws(() => parseFhRunArgs(['report']), /run id is required/);
  assert.throws(() => parseFhRunArgs(['report', 'run-12345678', '--bogus']), /unknown option/);
});
