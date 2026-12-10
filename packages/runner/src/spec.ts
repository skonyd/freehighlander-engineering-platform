import type { DataClassification } from '@freehighlander/governance';
import {
  publishWorkflow,
  type PublishedWorkflow,
  type WorkflowNodeKind,
} from '@freehighlander/orchestration';

export type GateSpec =
  | { readonly type: 'nonEmpty' }
  | { readonly type: 'contains'; readonly value: string }
  | { readonly type: 'regex'; readonly pattern: string };

export interface RoleSpec {
  readonly model: string;
  readonly effort?: string;
  readonly instructions: string;
}

export interface RunnableWorkflowSpec {
  readonly workflow: PublishedWorkflow;
  readonly classification: DataClassification;
  readonly roles: Readonly<Record<string, RoleSpec>>;
  readonly gates: Readonly<Record<string, GateSpec>>;
}

const classifications = new Set(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET']);

/** Validate an untrusted (parsed JSON/YAML) workflow file into a runnable spec. */
export function parseRunnableWorkflow(raw: unknown): RunnableWorkflowSpec {
  const doc = asRecord(raw, 'workflow file');
  const nodesRaw = asArray(doc.nodes, 'nodes');
  const edgesRaw = asArray(doc.edges ?? [], 'edges');

  const gates: Record<string, GateSpec> = {};
  const nodes = nodesRaw.map((entry, index) => {
    const node = asRecord(entry, `nodes[${index}]`);
    const id = asString(node.id, `nodes[${index}].id`);
    const kind = asString(node.kind, `nodes[${id}].kind`) as WorkflowNodeKind;
    if (node.gate !== undefined) gates[id] = parseGate(node.gate, id);
    return {
      id,
      kind,
      ...(node.role === undefined ? {} : { role: asString(node.role, `nodes[${id}].role`) }),
    };
  });

  const edges = edgesRaw.map((entry, index) => {
    const edge = asRecord(entry, `edges[${index}]`);
    return {
      from: asString(edge.from, `edges[${index}].from`),
      to: asString(edge.to, `edges[${index}].to`),
    };
  });

  const roles: Record<string, RoleSpec> = {};
  for (const [name, value] of Object.entries(asRecord(doc.roles ?? {}, 'roles'))) {
    const role = asRecord(value, `roles.${name}`);
    roles[name] = {
      model: asString(role.model, `roles.${name}.model`),
      instructions: asString(role.instructions, `roles.${name}.instructions`),
      ...(role.effort === undefined
        ? {}
        : { effort: asString(role.effort, `roles.${name}.effort`) }),
    };
  }

  for (const node of nodes) {
    if (node.kind === 'MODEL') {
      if (!node.role) throw new Error(`MODEL node ${node.id} requires a role`);
      if (!roles[node.role])
        throw new Error(`MODEL node ${node.id} references unknown role ${node.role}`);
    }
    if (node.kind === 'GATE' && !gates[node.id]) {
      throw new Error(`GATE node ${node.id} requires a gate spec`);
    }
  }

  const classification = String(doc.classification ?? 'INTERNAL');
  if (!classifications.has(classification)) {
    throw new Error(`classification must be one of ${[...classifications].join(', ')}`);
  }

  const workflow = publishWorkflow({
    id: asString(doc.id, 'id'),
    version: asString(doc.version, 'version'),
    nodes,
    edges,
  });

  return { workflow, classification: classification as DataClassification, roles, gates };
}

export function evaluateGate(gate: GateSpec, input: string): { passed: boolean; reason: string } {
  switch (gate.type) {
    case 'nonEmpty':
      return input.trim().length > 0
        ? { passed: true, reason: 'non-empty' }
        : { passed: false, reason: 'input is empty' };
    case 'contains':
      return input.includes(gate.value)
        ? { passed: true, reason: 'contains required text' }
        : { passed: false, reason: 'required text not found' };
    case 'regex':
      return new RegExp(gate.pattern, 'u').test(input)
        ? { passed: true, reason: 'pattern matched' }
        : { passed: false, reason: 'pattern did not match' };
  }
}

function parseGate(raw: unknown, nodeId: string): GateSpec {
  const gate = asRecord(raw, `nodes[${nodeId}].gate`);
  const type = asString(gate.type, `nodes[${nodeId}].gate.type`);
  if (type === 'nonEmpty') return { type };
  if (type === 'contains') return { type, value: asString(gate.value, `gate ${nodeId}.value`) };
  if (type === 'regex') {
    const pattern = asString(gate.pattern, `gate ${nodeId}.pattern`);
    new RegExp(pattern, 'u');
    return { type, pattern };
  }
  throw new Error(`unknown gate type for ${nodeId}: ${type}`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${label} must be a non-empty string`);
  return value;
}
