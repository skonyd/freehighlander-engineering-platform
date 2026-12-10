import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildNodeApprovalRequest,
  contextBindingOf,
  readRunState,
  trustedDecisionVerifier,
} from '../../../packages/runner/dist/index.js';
import { readJsonlEvents } from '../../../packages/telemetry/dist/index.js';
import { loadTrust } from './fh-approver.mjs';
import { loadWorkflowFile } from './fh-run.mjs';

const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const runsDir = (root) => path.join(root, '.freehighlander', 'runtime', 'runs');
const eventsFile = (root) => path.join(root, '.freehighlander', 'runtime', 'events.jsonl');

async function loadRun(root, runId) {
  const state = await readRunState(runsDir(root), runId);
  let events = [];
  try {
    events = (await readJsonlEvents(eventsFile(root))).filter((event) => event.runId === runId);
  } catch {
    events = [];
  }
  return { state, events };
}

/**
 * Offline integrity audit of a finished or halted run. It calls no model and changes nothing:
 * workflow identity, artifact bytes, signed human decisions and telemetry must all agree with the state.
 */
export async function executeFhVerify({ parsed, root }) {
  const { state, events } = await loadRun(root, parsed.runId);
  const errors = [];
  const warnings = [];
  const checks = [];

  // 1. workflow identity
  let spec;
  try {
    spec = await loadWorkflowFile(state.workflowFile);
    if (spec.workflow.workflowHash !== state.workflowHash) {
      errors.push('workflow file changed since the run (hash mismatch)');
    } else {
      checks.push('workflow hash matches the run');
    }
  } catch (error) {
    warnings.push(`workflow file could not be re-read: ${error.message.slice(0, 120)}`);
  }

  // 2. artifacts
  let verified = 0;
  for (const [nodeId, artifact] of Object.entries(state.artifacts)) {
    if (!artifact.path) continue;
    try {
      const actual = sha256(await readFile(artifact.path, 'utf8'));
      if (actual !== artifact.hash)
        errors.push(`artifact ${nodeId}: file content does not match the recorded hash`);
      else verified += 1;
    } catch {
      warnings.push(`artifact ${nodeId}: file not found (${path.basename(artifact.path)})`);
    }
  }
  const outputMismatches = Object.entries(state.artifacts).filter(
    ([nodeId, artifact]) =>
      state.outputs[nodeId] !== undefined && sha256(state.outputs[nodeId]) !== artifact.hash,
  );
  for (const [nodeId] of outputMismatches)
    errors.push(`output ${nodeId}: state output does not match its artifact hash`);
  checks.push(`${verified} artifact file(s) match their recorded hashes`);

  // 3. human decisions
  const trust = await loadTrust(root);
  const verifier = trustedDecisionVerifier(trust);
  const approvals = [];
  for (const [nodeId, decision] of Object.entries(state.decisions)) {
    if (!spec) {
      warnings.push(`decision for ${nodeId} could not be re-bound (workflow unavailable)`);
      continue;
    }
    // At the time of the decision a HUMAN node had no output of its own (approval later passes the upstream
    // through); verdict/DEBATE/LOOP nodes already carried the output the human reviewed.
    const isHuman =
      spec.workflow.definition.nodes.find((node) => node.id === nodeId)?.kind === 'HUMAN';
    const parents = spec.workflow.definition.edges
      .filter((edge) => edge.to === nodeId)
      .map((edge) => edge.from);
    const upstream = [...parents, ...(isHuman ? [] : [nodeId])].flatMap((id) =>
      state.outputs[id] === undefined ? [] : [{ id, text: state.outputs[id] }],
    );
    const request = buildNodeApprovalRequest({
      runId: state.runId,
      workflowHash: state.workflowHash,
      bindingPlanHashes: state.bindingPlanHashes,
      ...(contextBindingOf(spec, state.contextHash)
        ? { contextHash: contextBindingOf(spec, state.contextHash) }
        : {}),
      riskTier: spec.riskTier,
      nodeId,
      upstream,
    });
    const result =
      decision.requestHash === request.requestHash
        ? verifier(request, decision)
        : { ok: false, reason: 'bound to different evidence than the recorded outputs' };
    if (!result.ok) errors.push(`decision for ${nodeId} does not verify: ${result.reason}`);
    approvals.push({
      nodeId,
      decision: decision.decision,
      approverId: decision.approverId,
      verified: result.ok,
      signedAt: decision.signature?.signedAt ?? null,
    });
  }
  if (approvals.length > 0) {
    checks.push(
      `${approvals.filter((a) => a.verified).length}/${approvals.length} human decision(s) verify`,
    );
  }

  // 4. telemetry agrees with the state
  if (events.length === 0) {
    warnings.push('no telemetry events found for this run (events.jsonl missing or rotated)');
  } else {
    for (const [nodeId, value] of Object.entries(state.states)) {
      if (value !== 'PASSED') continue;
      const completed = events.some(
        (event) =>
          event.type === 'node.completed' &&
          event.node?.id === nodeId &&
          event.execution?.status === 'PASSED',
      );
      const approved = events.some(
        (event) => event.type === 'human.decision' && event.payload.nodeId === nodeId,
      );
      if (!completed && !approved)
        warnings.push(`node ${nodeId} is PASSED in the state but has no completion event`);
    }
    for (const event of events.filter((e) => e.type === 'artifact.created')) {
      const recorded = state.artifacts[event.payload.nodeId];
      if (recorded && recorded.hash !== event.payload.outputHash) {
        errors.push(`artifact ${event.payload.nodeId}: telemetry hash differs from the run state`);
      }
    }
    for (const event of events.filter((e) => e.type === 'human.decision')) {
      const recorded = state.decisions[event.payload.nodeId];
      if (recorded && recorded.decisionHash !== event.payload.decisionHash) {
        errors.push(`decision ${event.payload.nodeId}: telemetry differs from the run state`);
      }
    }
    checks.push(`${events.length} telemetry event(s) consistent with the state`);
  }

  return {
    ok: errors.length === 0,
    runId: state.runId,
    workflowHash: state.workflowHash,
    nodes: Object.fromEntries(Object.entries(state.states)),
    approvals,
    checks,
    errors,
    warnings,
  };
}

export function formatVerify(report) {
  const lines = [`run ${report.runId}  workflow=${report.workflowHash.slice(0, 12)}`];
  for (const check of report.checks) lines.push(`  ok: ${check}`);
  for (const approval of report.approvals) {
    lines.push(
      `  ${approval.decision} ${approval.nodeId} by ${approval.approverId} (${approval.verified ? 'signature verified' : 'NOT verified'})`,
    );
  }
  for (const warning of report.warnings) lines.push(`warning: ${warning}`);
  for (const error of report.errors) lines.push(`ERROR: ${error}`);
  lines.push(report.ok ? 'verify: OK' : `verify: FAILED (${report.errors.length} error(s))`);
  return lines.join('\n');
}

/** The run's digital thread: what ran on which model, what it produced, who approved, what was committed. */
export async function executeFhLineage({ parsed, root }) {
  const { state, events } = await loadRun(root, parsed.runId);
  const spec = await loadWorkflowFile(state.workflowFile).catch(() => undefined);
  const order = spec
    ? spec.workflow.definition.nodes.map((node) => node.id)
    : Object.keys(state.states);
  const models = new Map();
  for (const event of events) {
    if (event.type === 'model.call.completed' && event.execution?.status === 'SUCCEEDED') {
      const base = String(event.payload.nodeId).split('.')[0];
      const list = models.get(base) ?? [];
      list.push({
        provider: event.model?.provider,
        model: event.model?.model,
        binding: event.model?.bindingId ?? null,
        tokens: event.usage?.totalTokens ?? null,
      });
      models.set(base, list);
    }
  }
  const nodes = order.map((nodeId) => {
    const definition = spec?.workflow.definition.nodes.find((node) => node.id === nodeId);
    const parents = spec
      ? spec.workflow.definition.edges.filter((edge) => edge.to === nodeId).map((edge) => edge.from)
      : [];
    const decision = state.decisions[nodeId];
    return {
      id: nodeId,
      kind: definition?.kind ?? null,
      state: state.states[nodeId] ?? 'UNKNOWN',
      after: parents,
      models: models.get(nodeId) ?? [],
      artifactHash: state.artifacts[nodeId]?.hash ?? null,
      approval: decision
        ? {
            decision: decision.decision,
            approverId: decision.approverId,
            decisionHash: decision.decisionHash,
          }
        : null,
      detail: state.details[nodeId] ?? null,
    };
  });
  const commit = (() => {
    for (const nodeId of order) {
      try {
        const parsedOutput = JSON.parse(state.outputs[nodeId] ?? 'null');
        if (parsedOutput?.branch && parsedOutput?.headRevision)
          return { node: nodeId, ...parsedOutput };
      } catch {
        // not JSON
      }
    }
    return null;
  })();
  return {
    runId: state.runId,
    workflowHash: state.workflowHash,
    task: state.task,
    budget: state.budget ?? null,
    workspace: state.workspace?.workspacePath ?? null,
    nodes,
    commit,
  };
}

export function formatLineage(thread) {
  const lines = [`run ${thread.runId}  task: ${thread.task}`];
  for (const node of thread.nodes) {
    const model = node.models.length
      ? `  [${[...new Set(node.models.map((m) => `${m.provider}/${m.model}`))].join(', ')}]`
      : '';
    const artifact = node.artifactHash ? `  artifact ${node.artifactHash.slice(0, 10)}` : '';
    const approval = node.approval
      ? `  ${node.approval.decision} by ${node.approval.approverId}`
      : '';
    const after = node.after.length ? `  after ${node.after.join(', ')}` : '';
    lines.push(
      `  ${node.state.padEnd(14)} ${node.id} (${node.kind ?? '?'})${model}${artifact}${approval}${after}`,
    );
  }
  if (thread.commit)
    lines.push(
      `  commit: ${thread.commit.branch} @ ${thread.commit.headRevision.slice(0, 12)} (${thread.commit.paths.length} file(s), via ${thread.commit.node})`,
    );
  if (thread.budget)
    lines.push(
      `  budget: calls=${thread.budget.calls} tokens=${thread.budget.tokens} cost=$${thread.budget.costUsd}`,
    );
  return lines.join('\n');
}
