import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { prepareProviderEgress, type DataPolicy } from '@freehighlander/governance';
import type { FailureClass } from '@freehighlander/telemetry';
import type { ProviderAdapter } from '@freehighlander/model-runtime';
import {
  createInitialNodeStates,
  propagateWorkflowStates,
  transitionNodeState,
  type WorkflowNodeState,
} from '@freehighlander/orchestration';
import { TelemetryEmitter, newRunId, type EventSink } from '@freehighlander/telemetry';

import { evaluateGate, type RunnableWorkflowSpec } from './spec.js';

export type RunStatus = 'COMPLETED' | 'FAILED' | 'HUMAN_REQUIRED' | 'BLOCKED';

export interface RunWorkflowOptions {
  readonly spec: RunnableWorkflowSpec;
  readonly task: string;
  readonly provider: ProviderAdapter;
  readonly sink: EventSink;
  readonly dataPolicy: DataPolicy;
  /** True when the provider endpoint is not on this machine (affects egress policy). */
  readonly remote: boolean;
  /** Explicit operator approval for INTERNAL remote egress. Never derived from model output. */
  readonly policyApproved?: boolean;
  /** When set, node outputs are written to <artifactDir>/<runId>/<nodeId>.md */
  readonly artifactDir?: string;
  readonly runId?: string;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface NodeOutcome {
  readonly nodeId: string;
  readonly state: WorkflowNodeState;
  readonly detail?: string;
  readonly artifactHash?: string;
  readonly artifactPath?: string;
}

export interface RunResult {
  readonly runId: string;
  readonly status: RunStatus;
  readonly workflowHash: string;
  readonly nodes: readonly NodeOutcome[];
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * Executes a published workflow sequentially. Model output is treated as data: it is hashed,
 * stored as an artifact and only ever gates downstream nodes through deterministic gate specs.
 * HUMAN nodes halt the run; nothing here grants authority.
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<RunResult> {
  const { spec, provider } = options;
  const { workflow } = spec;
  const runId = options.runId ?? newRunId();
  const emitter = new TelemetryEmitter(
    {
      runId,
      workflow: {
        id: workflow.definition.id,
        version: workflow.definition.version,
        hash: workflow.workflowHash,
      },
    },
    options.sink,
    options.now ? { now: options.now } : {},
  );

  const outputs = new Map<string, string>();
  const details = new Map<string, string>();
  const artifacts = new Map<string, { hash: string; path?: string }>();
  let states = createInitialNodeStates(workflow);
  const set = (nodeId: string, next: WorkflowNodeState): void => {
    states = transitionNodeState(states, nodeId, next);
  };
  const predecessors = (nodeId: string): string[] =>
    workflow.definition.edges.filter((edge) => edge.to === nodeId).map((edge) => edge.from);

  await emitter.emit('run.started', { taskHash: sha256(options.task), provider: provider.id });

  for (;;) {
    const ready = workflow.definition.nodes
      .filter((node) => states[node.id] === 'READY')
      .sort((left, right) => left.id.localeCompare(right.id));
    const node = ready[0];
    if (!node) break;

    const nodeMeta = { node: { id: node.id, type: node.kind } };
    const upstream = predecessors(node.id).flatMap((id) =>
      outputs.has(id) ? [{ id, text: outputs.get(id) as string }] : [],
    );

    if (node.kind === 'HUMAN') {
      set(node.id, 'HUMAN_REQUIRED');
      details.set(node.id, 'awaiting human decision');
      await emitter.emit('human.required', { nodeId: node.id }, nodeMeta);
      states = propagateWorkflowStates(workflow, states);
      continue;
    }

    if (node.kind !== 'MODEL' && node.kind !== 'GATE') {
      set(node.id, 'RUNNING');
      set(node.id, 'BLOCKED');
      details.set(node.id, `node kind ${node.kind} is not supported by the runner yet`);
      await emitter.emit(
        'node.completed',
        { nodeId: node.id, reason: 'unsupported_node_kind' },
        { ...nodeMeta, execution: { status: 'BLOCKED' } },
      );
      states = propagateWorkflowStates(workflow, states);
      continue;
    }

    set(node.id, 'RUNNING');
    await emitter.emit('node.started', { nodeId: node.id }, nodeMeta);
    const started = Date.now();

    if (node.kind === 'GATE') {
      const gate = spec.gates[node.id];
      const verdict = evaluateGate(gate!, upstream.map((entry) => entry.text).join('\n'));
      await emitter.emit('gate.started', { nodeId: node.id, gate: gate!.type }, nodeMeta);
      await emitter.emit(
        'gate.completed',
        { nodeId: node.id, gate: gate!.type, passed: verdict.passed, reason: verdict.reason },
        { ...nodeMeta, execution: { status: verdict.passed ? 'PASSED' : 'FAILED' } },
      );
      details.set(node.id, verdict.reason);
      set(node.id, verdict.passed ? 'PASSED' : 'FAILED');
      if (verdict.passed) outputs.set(node.id, upstream.map((entry) => entry.text).join('\n'));
    } else {
      const role = spec.roles[node.role as string]!;
      const input = [
        role.instructions,
        ...upstream.map((entry) => `--- ${entry.id} ---\n${entry.text}`),
        `Task: ${options.task}`,
      ].join('\n\n');

      const egress = prepareProviderEgress(options.dataPolicy, {
        packetId: `${runId}:${node.id}`,
        providerId: provider.id,
        classification: spec.classification,
        remote: options.remote,
        policyApproved: options.policyApproved === true,
        providerBindingApproved: false,
        payload: { input },
      });
      await emitter.emit('provider.egress.decision', egress.telemetryPayload, nodeMeta);

      if (!egress.packet) {
        details.set(node.id, `provider egress denied: ${egress.decision.reason}`);
        set(node.id, 'FAILED');
        await emitter.emit(
          'node.completed',
          { nodeId: node.id, reason: 'egress_denied' },
          { ...nodeMeta, execution: { status: 'FAILED', failureClass: 'policy' } },
        );
        states = propagateWorkflowStates(workflow, states);
        continue;
      }

      const safeInput = (egress.packet.sanitizedPayload as { input: string }).input;
      const modelMeta = {
        logicalRole: node.role as string,
        provider: provider.id,
        model: role.model,
        ...(role.effort ? { effort: role.effort } : {}),
      };
      await emitter.emit(
        'model.call.started',
        { nodeId: node.id, inputHash: egress.packet.contentHash },
        { ...nodeMeta, model: modelMeta },
      );
      try {
        const response = await provider.invoke({
          logicalRole: node.role as string,
          input: safeInput,
          model: role.model,
          ...(role.effort ? { effort: role.effort } : {}),
          timeoutMs: options.timeoutMs ?? 120_000,
        });
        const outputHash = sha256(response.output);
        let artifactPath: string | undefined;
        if (options.artifactDir) {
          const directory = path.join(options.artifactDir, runId);
          await mkdir(directory, { recursive: true });
          artifactPath = path.join(directory, `${node.id}.md`);
          await writeFile(artifactPath, response.output, { encoding: 'utf8', mode: 0o600 });
        }
        artifacts.set(node.id, {
          hash: outputHash,
          ...(artifactPath ? { path: artifactPath } : {}),
        });
        outputs.set(node.id, response.output);
        await emitter.emit(
          'model.call.completed',
          { nodeId: node.id, outputHash },
          {
            ...nodeMeta,
            model: modelMeta,
            execution: { status: 'SUCCEEDED', durationMs: Date.now() - started },
            usage: response.usage ?? {},
          },
        );
        await emitter.emit(
          'artifact.created',
          { nodeId: node.id, outputHash, bytes: Buffer.byteLength(response.output) },
          { ...nodeMeta, artifactIds: [outputHash] },
        );
        set(node.id, 'PASSED');
      } catch (error) {
        const kind = (error as { kind?: string }).kind;
        const failureClass: FailureClass = failureClassOf(kind);
        details.set(node.id, `provider call failed (${kind ?? 'unknown'})`);
        await emitter.emit(
          'model.call.completed',
          { nodeId: node.id, errorKind: kind ?? 'unknown' },
          {
            ...nodeMeta,
            model: modelMeta,
            execution: { status: 'FAILED', durationMs: Date.now() - started, failureClass },
          },
        );
        set(node.id, 'FAILED');
      }
    }

    await emitter.emit(
      'node.completed',
      { nodeId: node.id },
      { ...nodeMeta, execution: { status: states[node.id] as string } },
    );
    states = propagateWorkflowStates(workflow, states);
  }

  const values = Object.values(states);
  const status: RunStatus = values.includes('FAILED')
    ? 'FAILED'
    : values.includes('HUMAN_REQUIRED')
      ? 'HUMAN_REQUIRED'
      : values.includes('BLOCKED')
        ? 'BLOCKED'
        : 'COMPLETED';
  await emitter.emit(
    'run.completed',
    { status },
    { execution: { status, result: status === 'COMPLETED' ? 'PASS' : status } },
  );

  return {
    runId,
    status,
    workflowHash: workflow.workflowHash,
    nodes: workflow.definition.nodes.map((node) => ({
      nodeId: node.id,
      state: states[node.id] as WorkflowNodeState,
      ...(details.has(node.id) ? { detail: details.get(node.id) as string } : {}),
      ...(artifacts.has(node.id)
        ? {
            artifactHash: artifacts.get(node.id)!.hash,
            ...(artifacts.get(node.id)!.path
              ? { artifactPath: artifacts.get(node.id)!.path! }
              : {}),
          }
        : {}),
    })),
  };
}

function failureClassOf(kind: string | undefined): FailureClass {
  switch (kind) {
    case 'quota_exhausted':
      return 'quota';
    case 'rate_limited':
      return 'rate_limit';
    case 'auth_unavailable':
      return 'auth';
    case 'provider_unavailable':
      return 'provider';
    case 'transport_failure':
      return 'transport';
    case 'malformed_output':
      return 'contract';
    case 'semantic_failure':
      return 'semantic';
    default:
      return 'unknown';
  }
}
