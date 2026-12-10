/**
 * Role reassignment: hand a role to a different, already declared binding mid-run and continue.
 *
 * The workflow file stays the single source of truth for what may run: a reassignment can only choose
 * among the `bindings` the workflow declares, the full workflow validation (including producer/reviewer
 * independence) is re-run on the result, and only roles that have not produced accepted output yet can
 * move. Finished work and approvals are never rewritten.
 */
import { createInitialNodeStates } from '@freehighlander/orchestration';

import type { RunState } from './state-store.js';

export interface RoleOverride {
  readonly role: string;
  /** Ordered binding ids that replace the role's binding list (primary first). */
  readonly bindings: readonly string[];
  readonly reason: string;
  readonly at: string;
  /** Set once the runner has recorded the change in telemetry. */
  readonly recorded?: boolean;
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
export const MIN_REASSIGN_REASON_CHARS = 10;

interface RawWorkflow {
  roles?: Record<string, { bindings?: unknown; model?: unknown }>;
  bindings?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Applies overrides to the untrusted raw workflow document, before it is parsed and validated. */
export function applyRoleOverrides(
  raw: unknown,
  overrides: readonly RoleOverride[] | undefined,
): unknown {
  if (!overrides || overrides.length === 0) return raw;
  const doc = structuredClone(raw) as RawWorkflow;
  for (const override of overrides) {
    const role = doc.roles?.[override.role];
    if (!role) throw new Error(`reassign: workflow has no role "${override.role}"`);
    if (!Array.isArray(role.bindings)) {
      throw new Error(`reassign: role "${override.role}" has no binding list to replace`);
    }
    for (const id of override.bindings) {
      if (!doc.bindings || !(id in doc.bindings)) {
        throw new Error(`reassign: binding "${id}" is not declared in the workflow`);
      }
    }
    role.bindings = [...override.bindings];
  }
  return doc;
}

export function createRoleOverride(input: {
  readonly role: string;
  readonly bindings: readonly string[];
  readonly reason: string;
  readonly now?: Date;
}): RoleOverride {
  if (!SAFE.test(input.role)) throw new Error('reassign: invalid role name');
  if (input.bindings.length === 0 || new Set(input.bindings).size !== input.bindings.length) {
    throw new Error('reassign: --to needs one or more distinct binding ids');
  }
  for (const id of input.bindings) {
    if (!SAFE.test(id)) throw new Error(`reassign: invalid binding id "${id}"`);
  }
  if (input.reason.trim().length < MIN_REASSIGN_REASON_CHARS) {
    throw new Error(`reassign: --reason needs at least ${MIN_REASSIGN_REASON_CHARS} characters`);
  }
  return {
    role: input.role,
    bindings: [...input.bindings],
    reason: input.reason.trim(),
    at: (input.now ?? new Date()).toISOString(),
  };
}

/**
 * Returns the run state with the role's nodes (and everything blocked behind them) ready to run again.
 * Refuses when it would rewrite history: a node of the role already passed, is running, or a human
 * decision is pending or recorded (it was bound to the binding plans in force when it was requested).
 */
export function reassignRoleInState(
  state: RunState,
  workflow: Parameters<typeof createInitialNodeStates>[0],
  nodesOfRole: readonly string[],
  override: RoleOverride,
): RunState {
  if (nodesOfRole.length === 0) {
    throw new Error(`reassign: no node uses role "${override.role}"`);
  }
  for (const id of nodesOfRole) {
    const current = state.states[id];
    if (current === 'PASSED' || current === 'RUNNING' || current === 'HUMAN_REQUIRED') {
      throw new Error(
        `reassign: node ${id} of role "${override.role}" is ${current}; finished work is never rewritten`,
      );
    }
  }
  if (Object.keys(state.pendingHuman).length > 0 || Object.keys(state.decisions).length > 0) {
    throw new Error(
      'reassign: a human decision is pending or recorded and is bound to the current binding plans',
    );
  }

  const initial = createInitialNodeStates(workflow);
  const states: Record<string, string> = { ...state.states };
  const outputs = { ...state.outputs };
  const details = { ...state.details };
  const artifacts = { ...state.artifacts };
  for (const [id, value] of Object.entries(state.states)) {
    if (value === 'FAILED' && nodesOfRole.includes(id)) {
      states[id] = initial[id] as string;
    } else if (value === 'BLOCKED') {
      states[id] = initial[id] === 'READY' ? 'READY' : 'PENDING';
    } else {
      continue;
    }
    delete outputs[id];
    delete details[id];
    delete artifacts[id];
  }
  return {
    ...state,
    states,
    outputs,
    details,
    artifacts,
    overrides: [...(state.overrides ?? []), override],
  };
}

export interface NodeRetry {
  readonly nodeId: string;
  readonly reason: string;
  readonly at: string;
  /** Set once the runner has recorded the retry in telemetry. */
  readonly recorded?: boolean;
}

export function createNodeRetry(input: {
  readonly nodeId: string;
  readonly reason: string;
  readonly now?: Date;
}): NodeRetry {
  if (!SAFE.test(input.nodeId)) throw new Error('retry: invalid node id');
  if (input.reason.trim().length < MIN_REASSIGN_REASON_CHARS) {
    throw new Error(`retry: --reason needs at least ${MIN_REASSIGN_REASON_CHARS} characters`);
  }
  return {
    nodeId: input.nodeId,
    reason: input.reason.trim(),
    at: (input.now ?? new Date()).toISOString(),
  };
}

/**
 * Makes one FAILED node (and the nodes blocked behind it) runnable again with the bindings it already
 * had. Accepted output, human decisions and consumed budget stay exactly as they were: a retry costs
 * budget like any other call and never rewrites history.
 */
export function retryNodeInState(
  state: RunState,
  workflow: Parameters<typeof createInitialNodeStates>[0],
  retry: NodeRetry,
): RunState {
  const current = state.states[retry.nodeId];
  if (current === undefined) throw new Error(`retry: run has no node "${retry.nodeId}"`);
  if (current !== 'FAILED') {
    throw new Error(
      `retry: node ${retry.nodeId} is ${current}; only a FAILED node can be retried (finished work is never rewritten)`,
    );
  }
  const initial = createInitialNodeStates(workflow);
  const states: Record<string, string> = {
    ...state.states,
    [retry.nodeId]: initial[retry.nodeId] as string,
  };
  const outputs = { ...state.outputs };
  const details = { ...state.details };
  const artifacts = { ...state.artifacts };
  delete outputs[retry.nodeId];
  delete details[retry.nodeId];
  delete artifacts[retry.nodeId];
  for (const [id, value] of Object.entries(state.states)) {
    if (value !== 'BLOCKED') continue;
    states[id] = initial[id] === 'READY' ? 'READY' : 'PENDING';
    delete outputs[id];
    delete details[id];
    delete artifacts[id];
  }
  return {
    ...state,
    states,
    outputs,
    details,
    artifacts,
    retries: [...(state.retries ?? []), retry],
  };
}
