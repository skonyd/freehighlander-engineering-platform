import path from 'node:path';

import { readRunState } from '../../../packages/runner/dist/index.js';
import { readJsonlEvents } from '../../../packages/telemetry/dist/index.js';

const eventsFile = (root) => path.join(root, '.freehighlander', 'runtime', 'events.jsonl');

const num = (value) => (Number.isFinite(value) ? value : 0);

/**
 * Where did a run's tokens, calls and time go? Reads only the run's telemetry (no model, no network)
 * and groups it per node, so an expensive node is visible and the biggest lever is named.
 */
export async function executeFhReport({ parsed, root }) {
  const state = await readRunState(
    path.join(root, '.freehighlander', 'runtime', 'runs'),
    parsed.runId,
  );
  let events = [];
  try {
    events = (await readJsonlEvents(eventsFile(root))).filter((e) => e.runId === parsed.runId);
  } catch {
    events = [];
  }
  const nodes = new Map();
  const slot = (id) => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        nodeId: id,
        state: state.states[id] ?? 'UNKNOWN',
        calls: 0,
        failedCalls: 0,
        repairs: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        models: [],
        context: [],
      });
    }
    return nodes.get(id);
  };
  for (const event of events) {
    const id = event.node?.id ?? event.payload?.nodeId;
    if (!id) continue;
    if (event.type === 'model.call.completed') {
      const entry = slot(id.split('.')[0]);
      entry.calls += 1;
      if (event.execution?.status === 'FAILED') entry.failedCalls += 1;
      entry.repairs += num(event.payload?.repairs);
      entry.inputTokens += num(event.usage?.inputTokens);
      entry.cachedInputTokens += num(event.usage?.cachedInputTokens);
      entry.outputTokens += num(event.usage?.outputTokens);
      entry.totalTokens += num(event.usage?.totalTokens);
      entry.durationMs += num(event.execution?.durationMs);
      const label = `${event.model?.provider ?? '?'}/${event.model?.model ?? '?'}`;
      if (!entry.models.includes(label)) entry.models.push(label);
    } else if (event.type === 'context.packet.built') {
      const entry = slot(id.split('.')[0]);
      entry.context.push({
        kind: event.payload?.kind,
        files: event.payload?.files ?? event.payload?.entries?.length,
        bytes: event.payload?.bytes,
      });
    }
  }
  const rows = [...nodes.values()].filter((n) => n.calls > 0 || n.context.length > 0);
  const totalTokens = rows.reduce((sum, n) => sum + n.totalTokens, 0);
  for (const row of rows) row.share = totalTokens > 0 ? row.totalTokens / totalTokens : 0;
  rows.sort((a, b) => b.totalTokens - a.totalTokens);
  const hints = [];
  const top = rows[0];
  if (top && totalTokens > 0 && top.share >= 0.5 && rows.length > 1) {
    hints.push(
      `node ${top.nodeId} used ${Math.round(top.share * 100)}% of the tokens: cut its work first (fewer \`paths\`, a smaller task, a cheaper model for that role).`,
    );
  }
  for (const row of rows) {
    if (row.repairs > 0) {
      hints.push(
        `node ${row.nodeId} needed ${row.repairs} output repair(s): tighten its instructions or output schema.`,
      );
    }
    if (row.failedCalls > 0) {
      hints.push(
        `node ${row.nodeId} had ${row.failedCalls} failed call(s): see \`fh run circuits\` and consider a fallback binding.`,
      );
    }
    if (row.context.some((c) => c.kind === 'repo-worktree-write' || c.kind === 'repo-worktree')) {
      if (row.totalTokens > 100_000) {
        hints.push(
          `node ${row.nodeId} explores a worktree and used ${row.totalTokens} tokens: name the exact files in \`paths\`, or use \`mode: snapshot\` for a known small set.`,
        );
      }
    }
    if (row.inputTokens > 0 && row.cachedInputTokens / row.inputTokens > 0.6) {
      hints.push(
        `node ${row.nodeId}: ${Math.round((row.cachedInputTokens / row.inputTokens) * 100)}% of input tokens were cache reads (cheap, but they still count against maxTokens).`,
      );
    }
  }
  const budget = state.budget ?? {};
  return {
    runId: state.runId,
    totalTokens,
    modelCalls: rows.reduce((sum, n) => sum + n.calls, 0),
    budget: budget.run ?? budget,
    nodes: rows,
    hints,
  };
}

export function formatReport(report) {
  const pad = (value, width) => String(value).padStart(width);
  const lines = [
    `run ${report.runId}: ${report.totalTokens} tokens over ${report.modelCalls} model call(s)`,
    '',
    `${'node'.padEnd(14)}${pad('tokens', 9)}${pad('share', 7)}${pad('calls', 7)}${pad('in', 9)}${pad('cached', 9)}${pad('out', 8)}${pad('sec', 6)}  state / model`,
  ];
  for (const n of report.nodes) {
    lines.push(
      `${n.nodeId.padEnd(14)}${pad(n.totalTokens, 9)}${pad(`${Math.round(n.share * 100)}%`, 7)}${pad(n.calls, 7)}${pad(n.inputTokens, 9)}${pad(n.cachedInputTokens, 9)}${pad(n.outputTokens, 8)}${pad(Math.round(n.durationMs / 1000), 6)}  ${n.state} ${n.models.join(',')}`,
    );
    for (const c of n.context) {
      lines.push(
        `  context: ${c.kind}${c.files !== undefined ? ` ${c.files} file(s)` : ''}${c.bytes !== undefined ? ` ${c.bytes} bytes` : ''}`,
      );
    }
  }
  if (report.hints.length > 0) lines.push('', 'hints:', ...report.hints.map((h) => `  - ${h}`));
  return lines.join('\n');
}
