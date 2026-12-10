import { createHash } from 'node:crypto';

import {
  createHumanApprovalRequest,
  recordHumanDecision,
  type HumanApprovalRequest,
  type HumanDecision,
  type HumanDecisionValue,
} from '@freehighlander/governance';

import type { RiskTier } from './spec.js';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

export interface PendingHuman {
  readonly requestHash: string;
  readonly evidenceHash: string;
}

export interface NodeApprovalContext {
  readonly runId: string;
  readonly workflowHash: string;
  readonly bindingPlanHashes: Readonly<Record<string, string>>;
  readonly riskTier: RiskTier;
  readonly nodeId: string;
  /** Outputs of the node's predecessors, i.e. exactly what the human is asked to approve. */
  readonly upstream: readonly { readonly id: string; readonly text: string }[];
}

export function evidenceHashOf(upstream: NodeApprovalContext['upstream']): string {
  return sha256(JSON.stringify(upstream.map((entry) => [entry.id, sha256(entry.text)])));
}

/**
 * Exact-binding approval request for a HUMAN node. Any change to the workflow, the resolved
 * bindings, the risk tier or the reviewed upstream outputs changes the request hash, which makes
 * an earlier decision stale.
 */
export function buildNodeApprovalRequest(context: NodeApprovalContext): HumanApprovalRequest {
  const runSnapshotHash = sha256(
    JSON.stringify({
      workflowHash: context.workflowHash,
      bindingPlans: Object.entries(context.bindingPlanHashes).sort(([a], [b]) =>
        a.localeCompare(b),
      ),
    }),
  );
  return createHumanApprovalRequest({
    policyDecision: {
      effect: 'HUMAN_REQUIRED',
      matchedRuleIds: ['workflow.human-node'],
      policyHash: sha256(`workflow.human-node@${context.workflowHash}`),
      reason: 'workflow declares a HUMAN node',
    },
    runSnapshotHash,
    repository: 'local-workspace',
    revision: context.runId,
    action: `approve-node:${context.nodeId}`,
    riskTier: context.riskTier,
    evidenceHash: evidenceHashOf(context.upstream),
  });
}

/** The only constructor of a decision: a HUMAN principal, supplied by the operator channel (CLI). */
export function recordOperatorDecision(
  request: HumanApprovalRequest,
  approverId: string,
  decision: HumanDecisionValue,
): HumanDecision {
  return recordHumanDecision(request, 'HUMAN', approverId, decision);
}
