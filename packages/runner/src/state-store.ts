import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { HumanDecision } from '@freehighlander/governance';

import type { PendingHuman } from './approval.js';
import type { BudgetLedgerSnapshot } from './budget.js';
import type { NodeRetry, RoleOverride } from './reassign.js';

export interface RunState {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly workflowHash: string;
  /** Hash of the per-node repoContext/memory settings (outside the engine's workflow hash). */
  readonly contextHash?: string;
  readonly workflowFile?: string;
  readonly task: string;
  readonly states: Readonly<Record<string, string>>;
  readonly outputs: Readonly<Record<string, string>>;
  readonly details: Readonly<Record<string, string>>;
  readonly artifacts: Readonly<Record<string, { hash: string; path?: string }>>;
  readonly bindingPlanHashes: Readonly<Record<string, string>>;
  /** Operator role reassignments (`fh run reassign`), applied to the workflow on every resume. */
  readonly overrides?: readonly RoleOverride[];
  /** Operator node retries (`fh run reassign --node`), recorded once in telemetry on resume. */
  readonly retries?: readonly NodeRetry[];
  readonly pendingHuman: Readonly<Record<string, PendingHuman>>;
  readonly decisions: Readonly<Record<string, HumanDecision>>;
  /** Consumed budget; persisted so `resume` cannot reset limits. */
  readonly budget?: BudgetLedgerSnapshot;
  /** Opaque workspace reference (e.g. worktree descriptor) so `resume` can re-attach. */
  readonly workspace?: unknown;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

export function runStatePath(stateDir: string, runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error('invalid run id');
  return path.join(stateDir, runId, 'state.json');
}

export async function writeRunState(stateDir: string, state: RunState): Promise<string> {
  const file = runStatePath(stateDir, state.runId);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
  return file;
}

export async function readRunState(stateDir: string, runId: string): Promise<RunState> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(runStatePath(stateDir, runId), 'utf8'));
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT')
      throw new Error(`run state not found: ${runId}`);
    throw new Error(`run state is unreadable: ${runId}`);
  }
  const state = parsed as Partial<RunState> | null;
  if (
    !state ||
    state.schemaVersion !== 1 ||
    state.runId !== runId ||
    !state.workflowHash ||
    !state.states
  ) {
    throw new Error(`run state is invalid: ${runId}`);
  }
  return state as RunState;
}

/** Returns a copy of `state` with an operator decision attached to a pending HUMAN node. */
export function withDecision(state: RunState, nodeId: string, decision: HumanDecision): RunState {
  if (!state.pendingHuman[nodeId] || state.states[nodeId] !== 'HUMAN_REQUIRED') {
    throw new Error(`node ${nodeId} is not awaiting a human decision`);
  }
  if (state.pendingHuman[nodeId]!.requestHash !== decision.requestHash) {
    throw new Error('decision does not match the pending approval request');
  }
  return { ...state, decisions: { ...state.decisions, [nodeId]: decision } };
}
