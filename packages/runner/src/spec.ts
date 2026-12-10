import { DEFAULT_MEMORY_BYTES, MAX_MEMORY_BYTES, MEMORY_TAG, MIN_MEMORY_BYTES } from './memory.js';
import {
  DEFAULT_REPO_CONTEXT_BYTES,
  MAX_REPO_CONTEXT_BYTES,
  MAX_REPO_CONTEXT_PATHS,
  MIN_REPO_CONTEXT_BYTES,
  normalizeRepoContextPath,
  type RepoContextKind,
  type RepoContextSpec,
} from './repo-context.js';
import { DEFAULT_COMMAND_TIMEOUT_MS, type CommandAction } from './workspace.js';
import { DEFAULT_WARN_AT, type BudgetLimits, type BudgetSpec, type Pricing } from './budget.js';
import {
  DEFAULT_REPAIR_ATTEMPTS,
  MAX_REPAIR_ATTEMPTS,
  parseSchemaLite,
  type OutputSpec,
  type VerdictValue,
} from './output-schema.js';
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

export interface CircuitBreakerSpec {
  readonly failureThreshold: number;
  readonly openDurationMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER: CircuitBreakerSpec = {
  failureThreshold: 3,
  openDurationMs: 60_000,
};

export interface IndependenceSpec {
  readonly enforce: boolean;
  /** Required (and recorded in telemetry) when the rule is explicitly waived. */
  readonly waiverReason?: string;
}

export const DEFAULT_PARALLEL_CONCURRENCY = 4;
export const MAX_PARALLEL_CONCURRENCY = 16;

export interface ParallelSpec {
  readonly maxConcurrency: number;
}

export interface MemorySpec {
  readonly tags: readonly string[];
  readonly maxBytes: number;
  /** `recency` (default) or `relevance`: rank entries by lexical relevance to the task first. */
  readonly rank: 'recency' | 'relevance';
}

export interface LoopSpec {
  /** Role that produces (and, on feedback, revises) the output. */
  readonly producer: string;
  /** Optional independent role with `output: verdict` that reviews each attempt. */
  readonly reviewer?: string;
  /** Optional operator-registered command run in the workspace after applying the attempt (needs `changes`). */
  readonly verify?: string;
  readonly maxIterations: number;
}

export const MAX_LOOP_ITERATIONS = 5;

export type DebateStrategy = 'unanimous' | 'majority';

export interface DebateSpec {
  readonly participants: readonly string[];
  readonly options: readonly string[];
  /** Positions that let the workflow continue; any other agreed position fails the node. */
  readonly passOn: readonly string[];
  readonly maxRounds: number;
  readonly strategy: DebateStrategy;
  /** Optional independent role that decides when the bounded debate stays unresolved. */
  readonly adjudicator?: string;
  /** Majority strategy only: integer vote weight (1-5) per participant; missing roles weigh 1. */
  readonly weights?: Readonly<Record<string, number>>;
  readonly question: string;
}

export const MAX_DEBATE_PARTICIPANTS = 4;
export const MAX_DEBATE_ROUNDS = 3;
export const MAX_DEBATE_WEIGHT = 5;

export type RiskTier = 'NORMAL' | 'HIGH' | 'CRITICAL';

export interface RoleSpec {
  /** Direct model on the default provider (legacy form). Mutually exclusive with `bindings`. */
  readonly model?: string;
  /** Ordered binding ids: primary first, then availability-only fallbacks. */
  readonly bindings?: readonly string[];
  readonly effort?: string;
  readonly instructions: string;
  /** Output contract; default is free text. `verdict`/`json` are validated before use. */
  readonly output?: OutputSpec;
  /** Price of the direct `model` (needed for cost budgets). Bindings carry their own pricing. */
  readonly pricing?: Pricing;
  /** Per-call timeout in ms (1s..1h); bounded further by the run's remaining wall-clock budget. */
  readonly timeoutMs?: number;
}

export interface ProviderSpec {
  readonly type: 'mock' | 'openai-compatible' | 'gemini' | 'anthropic' | 'cli';
  /** cli only: id of the operator-owned entry in .freehighlander/cli-providers.yaml. */
  readonly cli?: string;
  readonly baseUrl?: string;
  /** mock only: simulate a provider failure kind, e.g. quota_exhausted (for offline fallback demos). */
  readonly failWith?: string;
  /** mock only: JSON returned for `json`/`changes` roles (default: a minimal valid sample). */
  readonly mockJson?: unknown;
  /** mock only: verdict returned for `verdict` roles (default PASS). */
  readonly mockVerdict?: VerdictValue;
}

export interface BindingSpec {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly independenceGroup?: string;
  readonly pricing?: Pricing;
}

export interface RunnableWorkflowSpec {
  readonly workflow: PublishedWorkflow;
  readonly classification: DataClassification;
  readonly riskTier: RiskTier;
  readonly circuitBreaker: CircuitBreakerSpec;
  readonly parallel: Readonly<Record<string, ParallelSpec>>;
  readonly budget: BudgetSpec;
  readonly commands: Readonly<Record<string, CommandAction>>;
  readonly debates: Readonly<Record<string, DebateSpec>>;
  readonly memories: Readonly<Record<string, MemorySpec>>;
  /** MODEL nodes that asked for a read-only repository snapshot (`repoContext`). */
  readonly repoContexts: Readonly<Record<string, RepoContextSpec>>;
  readonly loops: Readonly<Record<string, LoopSpec>>;
  readonly independence: IndependenceSpec;
  readonly providers: Readonly<Record<string, ProviderSpec>>;
  readonly bindings: Readonly<Record<string, BindingSpec>>;
  readonly roles: Readonly<Record<string, RoleSpec>>;
  readonly gates: Readonly<Record<string, GateSpec>>;
}

// Same shape the egress policy requires for provider/binding identifiers (3-128 chars).
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;

function requireSafeId(id: string, label: string): void {
  if (!SAFE_ID.test(id)) {
    throw new Error(
      `${label} "${id}" must be 3-128 chars of letters, digits, '.', '_', ':' or '-'`,
    );
  }
}

const classifications = new Set(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET']);

/** Validate an untrusted (parsed JSON/YAML) workflow file into a runnable spec. */
export function parseRunnableWorkflow(raw: unknown): RunnableWorkflowSpec {
  const doc = asRecord(raw, 'workflow file');
  const nodesRaw = asArray(doc.nodes, 'nodes');
  const edgesRaw = asArray(doc.edges ?? [], 'edges');

  const gates: Record<string, GateSpec> = {};
  const parallel: Record<string, ParallelSpec> = {};
  const commands: Record<string, CommandAction> = {};
  const debateNodes: Record<string, unknown> = {};
  const loopNodes: Record<string, { raw: unknown; maxIterations: number }> = {};
  const memories: Record<string, MemorySpec> = {};
  const repoContexts: Record<string, RepoContextSpec> = {};
  const nodes = nodesRaw.map((entry, index) => {
    const node = asRecord(entry, `nodes[${index}]`);
    const id = asString(node.id, `nodes[${index}].id`);
    const kind = asString(node.kind, `nodes[${id}].kind`) as WorkflowNodeKind;
    if (node.gate !== undefined) gates[id] = parseGate(node.gate, id);
    if (kind === 'COMMAND') commands[id] = parseCommand(node.command, id);
    if (kind === 'DEBATE') debateNodes[id] = node.debate;
    let loopIterations: number | undefined;
    if (kind === 'LOOP') {
      const raw = asRecord(node.loop, `nodes[${id}].loop`);
      loopIterations = Number(raw.maxIterations ?? 3);
      if (
        !Number.isInteger(loopIterations) ||
        loopIterations < 1 ||
        loopIterations > MAX_LOOP_ITERATIONS
      ) {
        throw new Error(
          `nodes[${id}].loop.maxIterations must be an integer between 1 and ${MAX_LOOP_ITERATIONS}`,
        );
      }
      loopNodes[id] = { raw, maxIterations: loopIterations };
    }
    if (node.memory !== undefined) {
      if (kind !== 'MODEL' && kind !== 'DEBATE' && kind !== 'LOOP') {
        throw new Error(`nodes[${id}].memory is only valid on MODEL, DEBATE and LOOP nodes`);
      }
      memories[id] = parseMemorySpec(node.memory, id);
    }
    if (node.repoContext !== undefined) {
      if (kind !== 'MODEL') {
        throw new Error(`nodes[${id}].repoContext is only valid on MODEL nodes`);
      }
      repoContexts[id] = parseRepoContextSpec(node.repoContext, id);
    }
    if (kind === 'PARALLEL') {
      const maxConcurrency = Number(node.maxConcurrency ?? DEFAULT_PARALLEL_CONCURRENCY);
      if (
        !Number.isInteger(maxConcurrency) ||
        maxConcurrency < 1 ||
        maxConcurrency > MAX_PARALLEL_CONCURRENCY
      ) {
        throw new Error(
          `PARALLEL node ${id} maxConcurrency must be an integer between 1 and ${MAX_PARALLEL_CONCURRENCY}`,
        );
      }
      parallel[id] = { maxConcurrency };
    }
    return {
      id,
      kind,
      ...(node.role === undefined ? {} : { role: asString(node.role, `nodes[${id}].role`) }),
      ...(loopIterations === undefined ? {} : { maxIterations: loopIterations }),
    };
  });

  const edges = edgesRaw.map((entry, index) => {
    const edge = asRecord(entry, `edges[${index}]`);
    return {
      from: asString(edge.from, `edges[${index}].from`),
      to: asString(edge.to, `edges[${index}].to`),
    };
  });

  const providers: Record<string, ProviderSpec> = {};
  for (const [name, value] of Object.entries(asRecord(doc.providers ?? {}, 'providers'))) {
    requireSafeId(name, 'provider id');
    const provider = asRecord(value, `providers.${name}`);
    const type = asString(provider.type, `providers.${name}.type`);
    if (!['mock', 'openai-compatible', 'gemini', 'anthropic', 'cli'].includes(type)) {
      throw new Error(
        `providers.${name}.type must be mock, openai-compatible, gemini, anthropic or cli`,
      );
    }
    if (type === 'openai-compatible') asString(provider.baseUrl, `providers.${name}.baseUrl`);
    if (type === 'cli') requireSafeId(asString(provider.cli, `providers.${name}.cli`), 'cli id');
    providers[name] = {
      type: type as ProviderSpec['type'],
      ...(provider.baseUrl === undefined ? {} : { baseUrl: String(provider.baseUrl) }),
      ...(provider.cli === undefined ? {} : { cli: String(provider.cli) }),
      ...(provider.failWith === undefined ? {} : { failWith: String(provider.failWith) }),
      ...(provider.mockVerdict === undefined
        ? {}
        : { mockVerdict: parseMockVerdict(provider.mockVerdict, name) }),
      ...(provider.mockJson === undefined ? {} : { mockJson: provider.mockJson }),
    };
  }

  const bindings: Record<string, BindingSpec> = {};
  for (const [name, value] of Object.entries(asRecord(doc.bindings ?? {}, 'bindings'))) {
    requireSafeId(name, 'binding id');
    const binding = asRecord(value, `bindings.${name}`);
    const provider = asString(binding.provider, `bindings.${name}.provider`);
    if (!providers[provider])
      throw new Error(`bindings.${name} references unknown provider ${provider}`);
    bindings[name] = {
      provider,
      model: asString(binding.model, `bindings.${name}.model`),
      ...(binding.effort === undefined
        ? {}
        : { effort: asString(binding.effort, `bindings.${name}.effort`) }),
      ...(binding.independenceGroup === undefined
        ? {}
        : {
            independenceGroup: asString(
              binding.independenceGroup,
              `bindings.${name}.independenceGroup`,
            ),
          }),
      ...(binding.pricing === undefined
        ? {}
        : { pricing: parsePricing(binding.pricing, `bindings.${name}.pricing`) }),
    };
  }

  const roles: Record<string, RoleSpec> = {};
  for (const [name, value] of Object.entries(asRecord(doc.roles ?? {}, 'roles'))) {
    const role = asRecord(value, `roles.${name}`);
    const bindingIds =
      role.bindings === undefined
        ? undefined
        : asArray(role.bindings, `roles.${name}.bindings`).map((id, index) =>
            asString(id, `roles.${name}.bindings[${index}]`),
          );
    if ((role.model === undefined) === (bindingIds === undefined)) {
      throw new Error(`roles.${name} must define exactly one of model or bindings`);
    }
    if (bindingIds !== undefined) {
      if (bindingIds.length === 0) throw new Error(`roles.${name}.bindings must not be empty`);
      for (const id of bindingIds) {
        if (!bindings[id]) throw new Error(`roles.${name} references unknown binding ${id}`);
      }
    }
    roles[name] = {
      instructions: asString(role.instructions, `roles.${name}.instructions`),
      ...(role.model === undefined ? {} : { model: asString(role.model, `roles.${name}.model`) }),
      ...(bindingIds === undefined ? {} : { bindings: bindingIds }),
      ...(role.effort === undefined
        ? {}
        : { effort: asString(role.effort, `roles.${name}.effort`) }),
      ...(role.output === undefined ? {} : { output: parseOutputSpec(role.output, name) }),
      ...(role.pricing === undefined
        ? {}
        : { pricing: parsePricing(role.pricing, `roles.${name}.pricing`) }),
      ...(role.timeoutMs === undefined
        ? {}
        : { timeoutMs: parseTimeout(role.timeoutMs, `roles.${name}.timeoutMs`) }),
    };
  }

  const budget = parseBudget(doc.budget, roles, bindings, providers);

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

  for (const node of nodes) {
    if (node.kind === 'PARALLEL' && edges.filter((edge) => edge.from === node.id).length < 2) {
      throw new Error(`PARALLEL node ${node.id} requires at least 2 outgoing branches`);
    }
    if (node.kind === 'AGGREGATE' && edges.filter((edge) => edge.to === node.id).length < 2) {
      throw new Error(`AGGREGATE node ${node.id} requires at least 2 incoming branches`);
    }
  }

  const loops: Record<string, LoopSpec> = {};
  for (const [id, { raw, maxIterations }] of Object.entries(loopNodes)) {
    loops[id] = parseLoop(raw, id, maxIterations, roles);
  }

  const scopeOf = new Set<string>();
  for (const fork of nodes.filter((node) => node.kind === 'PARALLEL')) {
    const queue = edges.filter((edge) => edge.from === fork.id).map((edge) => edge.to);
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (scopeOf.has(id) || nodes.find((node) => node.id === id)?.kind === 'AGGREGATE') continue;
      scopeOf.add(id);
      queue.push(...edges.filter((edge) => edge.from === id).map((edge) => edge.to));
    }
  }
  for (const [id, loop] of Object.entries(loops)) {
    if (loop.verify && scopeOf.has(id)) {
      throw new Error(
        `LOOP node ${id} runs workspace commands and must not be inside a PARALLEL scope`,
      );
    }
  }
  for (const [id, command] of Object.entries(commands)) {
    if (scopeOf.has(id)) {
      throw new Error(
        `COMMAND node ${id} must not run inside a PARALLEL scope (workspace effects are sequential)`,
      );
    }
    if (command.action === 'commit') {
      // A commit may only follow a human decision and the diff evidence it is based on.
      const ancestors = new Set<string>();
      const queue = edges.filter((edge) => edge.to === id).map((edge) => edge.from);
      while (queue.length > 0) {
        const ancestor = queue.shift() as string;
        if (ancestors.has(ancestor)) continue;
        ancestors.add(ancestor);
        queue.push(...edges.filter((edge) => edge.to === ancestor).map((edge) => edge.from));
      }
      const ancestorNodes = nodes.filter((node) => ancestors.has(node.id));
      if (!ancestorNodes.some((node) => node.kind === 'HUMAN')) {
        throw new Error(`COMMAND node ${id} (commit) must come after a HUMAN approval node`);
      }
      if (!ancestorNodes.some((node) => commands[node.id]?.action === 'diff')) {
        throw new Error(`COMMAND node ${id} (commit) must come after a diff node`);
      }
    }
    if (command.action === 'apply-changes') {
      const source = nodes.find((node) => node.id === command.from);
      if (!source || !edges.some((edge) => edge.from === command.from && edge.to === id)) {
        throw new Error(`COMMAND node ${id} apply-changes.from must be a direct predecessor`);
      }
      const sourceRoleName = source.kind === 'LOOP' ? loops[source.id]?.producer : source.role;
      const sourceRole = sourceRoleName ? roles[sourceRoleName] : undefined;
      if (
        (source.kind !== 'MODEL' && source.kind !== 'LOOP') ||
        sourceRole?.output?.type !== 'changes'
      ) {
        throw new Error(
          `COMMAND node ${id} apply-changes.from must be a MODEL or LOOP node whose role outputs "changes"`,
        );
      }
    }
  }

  const debates: Record<string, DebateSpec> = {};
  for (const [id, raw] of Object.entries(debateNodes)) debates[id] = parseDebate(raw, id, roles);

  const independence = parseIndependence(doc.independence);
  if (independence.enforce) {
    checkDebateIndependence(debates, roles, bindings);
    checkLoopIndependence(loops, roles, bindings);
  }
  if (independence.enforce) checkReviewerIndependence(nodes, edges, roles, bindings);

  const classification = String(doc.classification ?? 'INTERNAL');
  if (!classifications.has(classification)) {
    throw new Error(`classification must be one of ${[...classifications].join(', ')}`);
  }

  const riskTier = String(doc.riskTier ?? 'NORMAL');
  if (!['NORMAL', 'HIGH', 'CRITICAL'].includes(riskTier)) {
    throw new Error('riskTier must be NORMAL, HIGH or CRITICAL');
  }

  const breaker = asRecord(doc.circuitBreaker ?? {}, 'circuitBreaker');
  const circuitBreaker: CircuitBreakerSpec = {
    failureThreshold: Number(breaker.failureThreshold ?? DEFAULT_CIRCUIT_BREAKER.failureThreshold),
    openDurationMs: Number(breaker.openDurationMs ?? DEFAULT_CIRCUIT_BREAKER.openDurationMs),
  };
  if (!Number.isInteger(circuitBreaker.failureThreshold) || circuitBreaker.failureThreshold < 1) {
    throw new Error('circuitBreaker.failureThreshold must be a positive integer');
  }
  if (!Number.isFinite(circuitBreaker.openDurationMs) || circuitBreaker.openDurationMs < 1) {
    throw new Error('circuitBreaker.openDurationMs must be a positive number');
  }

  const workflow = publishWorkflow({
    id: asString(doc.id, 'id'),
    version: asString(doc.version, 'version'),
    nodes,
    edges,
  });

  return {
    workflow,
    classification: classification as DataClassification,
    riskTier: riskTier as RiskTier,
    circuitBreaker,
    parallel,
    budget,
    commands,
    debates,
    memories,
    repoContexts,
    loops,
    independence,
    providers,
    bindings,
    roles,
    gates,
  };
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

function parseIndependence(raw: unknown): IndependenceSpec {
  if (raw === undefined) return { enforce: true };
  const value = asRecord(raw, 'independence');
  for (const key of Object.keys(value)) {
    if (key !== 'enforce' && key !== 'reason')
      throw new Error(`independence has unknown key "${key}"`);
  }
  if (typeof value.enforce !== 'boolean') throw new Error('independence.enforce must be a boolean');
  if (value.enforce) return { enforce: true };
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  if (reason.length < 10) {
    throw new Error('waiving independence requires independence.reason (at least 10 characters)');
  }
  return { enforce: false, waiverReason: reason.slice(0, 300) };
}

/** Independence groups of every candidate a role may call (primary and fallbacks). */
function groupsOf(role: RoleSpec, bindings: Readonly<Record<string, BindingSpec>>): string[] {
  if (role.bindings) {
    return role.bindings.map((id) => {
      const binding = bindings[id] as BindingSpec;
      return binding.independenceGroup ?? `${binding.provider}/${binding.model}`;
    });
  }
  return [`default/${role.model as string}`];
}

/**
 * "A producer cannot be the reviewer of its own output": a node whose role outputs a `verdict` must not
 * share an independence group (default: provider/model) with the MODEL nodes that produced what it
 * reviews — its direct MODEL predecessors and every ancestor that writes `changes`. Fallback candidates
 * are included, so an outage cannot silently collapse independence.
 */
function checkReviewerIndependence(
  nodes: readonly { id: string; kind: string; role?: string }[],
  edges: readonly { from: string; to: string }[],
  roles: Readonly<Record<string, RoleSpec>>,
  bindings: Readonly<Record<string, BindingSpec>>,
): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const parents = (id: string): string[] =>
    edges.filter((edge) => edge.to === id).map((edge) => edge.from);
  for (const reviewer of nodes) {
    const reviewerRole = reviewer.role ? roles[reviewer.role] : undefined;
    if (reviewer.kind !== 'MODEL' || reviewerRole?.output?.type !== 'verdict') continue;
    const reviewerGroups = new Set(groupsOf(reviewerRole, bindings));

    const producers = new Set<string>(
      parents(reviewer.id).filter((id) => byId.get(id)?.kind === 'MODEL'),
    );
    const queue = parents(reviewer.id);
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      const role = node?.role ? roles[node.role] : undefined;
      if (node?.kind === 'MODEL' && role?.output?.type === 'changes') producers.add(id);
      queue.push(...parents(id));
    }

    for (const id of producers) {
      const producerRole = roles[byId.get(id)?.role as string] as RoleSpec;
      const shared = groupsOf(producerRole, bindings).find((group) => reviewerGroups.has(group));
      if (shared !== undefined) {
        throw new Error(
          `reviewer node ${reviewer.id} is not independent from producer node ${id} (shared group "${shared}"): ` +
            'use a different model/provider, set distinct independenceGroup values, or waive with independence.reason',
        );
      }
    }
  }
}

function parseMemorySpec(raw: unknown, nodeId: string): MemorySpec {
  const memory = asRecord(raw, `nodes[${nodeId}].memory`);
  for (const key of Object.keys(memory)) {
    if (key !== 'tags' && key !== 'maxBytes' && key !== 'rank') {
      throw new Error(`nodes[${nodeId}].memory has unknown key "${key}"`);
    }
  }
  const tags = asArray(memory.tags, `nodes[${nodeId}].memory.tags`).map((entry, index) =>
    asString(entry, `nodes[${nodeId}].memory.tags[${index}]`),
  );
  if (tags.length < 1 || tags.length > 8 || new Set(tags).size !== tags.length) {
    throw new Error(`nodes[${nodeId}].memory.tags needs 1-8 distinct tags`);
  }
  for (const tag of tags) {
    if (!MEMORY_TAG.test(tag)) throw new Error(`nodes[${nodeId}].memory tag "${tag}" is invalid`);
  }
  const maxBytes = Number(memory.maxBytes ?? DEFAULT_MEMORY_BYTES);
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_MEMORY_BYTES || maxBytes > MAX_MEMORY_BYTES) {
    throw new Error(
      `nodes[${nodeId}].memory.maxBytes must be an integer between ${MIN_MEMORY_BYTES} and ${MAX_MEMORY_BYTES}`,
    );
  }
  const rank = String(memory.rank ?? 'recency');
  if (rank !== 'recency' && rank !== 'relevance') {
    throw new Error(`nodes[${nodeId}].memory.rank must be recency or relevance`);
  }
  return { tags, maxBytes, rank };
}

function parseRepoContextSpec(raw: unknown, nodeId: string): RepoContextSpec {
  const context = asRecord(raw, `nodes[${nodeId}].repoContext`);
  for (const key of Object.keys(context)) {
    if (key !== 'paths' && key !== 'maxBytes' && key !== 'mode') {
      throw new Error(`nodes[${nodeId}].repoContext has unknown key "${key}"`);
    }
  }
  const mode = String(context.mode ?? 'snapshot') as RepoContextKind;
  if (mode !== 'snapshot' && mode !== 'worktree-read' && mode !== 'worktree-write') {
    throw new Error(
      `nodes[${nodeId}].repoContext.mode must be snapshot, worktree-read or worktree-write`,
    );
  }
  const entries = asArray(context.paths ?? [], `nodes[${nodeId}].repoContext.paths`).map(
    (entry, index) => {
      const value = asString(entry, `nodes[${nodeId}].repoContext.paths[${index}]`);
      try {
        return normalizeRepoContextPath(value);
      } catch (error) {
        throw new Error(
          `nodes[${nodeId}].repoContext.paths[${index}]: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );
  const minPaths = mode === 'snapshot' ? 1 : 0;
  if (entries.length < minPaths || entries.length > MAX_REPO_CONTEXT_PATHS) {
    throw new Error(
      `nodes[${nodeId}].repoContext.paths needs ${minPaths}-${MAX_REPO_CONTEXT_PATHS} entries`,
    );
  }
  if (new Set(entries).size !== entries.length) {
    throw new Error(`nodes[${nodeId}].repoContext.paths must be distinct`);
  }
  const maxBytes = Number(context.maxBytes ?? DEFAULT_REPO_CONTEXT_BYTES);
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < MIN_REPO_CONTEXT_BYTES ||
    maxBytes > MAX_REPO_CONTEXT_BYTES
  ) {
    throw new Error(
      `nodes[${nodeId}].repoContext.maxBytes must be an integer between ${MIN_REPO_CONTEXT_BYTES} and ${MAX_REPO_CONTEXT_BYTES}`,
    );
  }
  return { mode, paths: entries, maxBytes };
}

function parseLoop(
  raw: unknown,
  nodeId: string,
  maxIterations: number,
  roles: Readonly<Record<string, RoleSpec>>,
): LoopSpec {
  const loop = asRecord(raw, `nodes[${nodeId}].loop`);
  const label = `nodes[${nodeId}].loop`;
  for (const key of Object.keys(loop)) {
    if (!['producer', 'reviewer', 'verify', 'maxIterations'].includes(key)) {
      throw new Error(`${label} has unknown key "${key}"`);
    }
  }
  const producer = asString(loop.producer, `${label}.producer`);
  const reviewer =
    loop.reviewer === undefined ? undefined : asString(loop.reviewer, `${label}.reviewer`);
  const verify = loop.verify === undefined ? undefined : asString(loop.verify, `${label}.verify`);
  for (const name of [producer, ...(reviewer ? [reviewer] : [])]) {
    if (!roles[name]) throw new Error(`${label} references unknown role ${name}`);
  }
  if (reviewer && reviewer === producer) {
    throw new Error(`${label}.reviewer must be a different role than the producer`);
  }
  if (!reviewer && !verify) {
    throw new Error(`${label} needs a reviewer and/or a verify command (an exit condition)`);
  }
  if (roles[producer]?.output?.type === 'verdict') {
    throw new Error(`${label}.producer must not output a verdict`);
  }
  if (reviewer && roles[reviewer]?.output?.type !== 'verdict') {
    throw new Error(`${label}.reviewer role ${reviewer} must declare output: { type: verdict }`);
  }
  if (verify) {
    if (!COMMAND_ID.test(verify))
      throw new Error(`${label}.verify must be a registered command id`);
    if (roles[producer]?.output?.type !== 'changes') {
      throw new Error(`${label}.verify needs a producer role with output: { type: changes }`);
    }
  }
  return {
    producer,
    ...(reviewer ? { reviewer } : {}),
    ...(verify ? { verify } : {}),
    maxIterations,
  };
}

/** A loop's reviewer must be independent of the producer it reviews (fallbacks included). */
function checkLoopIndependence(
  loops: Readonly<Record<string, LoopSpec>>,
  roles: Readonly<Record<string, RoleSpec>>,
  bindings: Readonly<Record<string, BindingSpec>>,
): void {
  for (const [nodeId, loop] of Object.entries(loops)) {
    if (!loop.reviewer) continue;
    const producerGroups = new Set(groupsOf(roles[loop.producer] as RoleSpec, bindings));
    const shared = groupsOf(roles[loop.reviewer] as RoleSpec, bindings).find((group) =>
      producerGroups.has(group),
    );
    if (shared !== undefined) {
      throw new Error(
        `LOOP node ${nodeId}: reviewer ${loop.reviewer} is not independent from producer ${loop.producer} ` +
          `(shared group "${shared}"); use a different model/provider or waive with independence.reason`,
      );
    }
  }
}

const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

function parseDebate(
  raw: unknown,
  nodeId: string,
  roles: Readonly<Record<string, RoleSpec>>,
): DebateSpec {
  if (raw === undefined) throw new Error(`DEBATE node ${nodeId} requires a debate spec`);
  const debate = asRecord(raw, `nodes[${nodeId}].debate`);
  const label = `nodes[${nodeId}].debate`;
  const participants = asArray(debate.participants, `${label}.participants`).map((entry, index) =>
    asString(entry, `${label}.participants[${index}]`),
  );
  if (participants.length < 2 || participants.length > MAX_DEBATE_PARTICIPANTS) {
    throw new Error(`${label}.participants needs 2-${MAX_DEBATE_PARTICIPANTS} roles`);
  }
  if (new Set(participants).size !== participants.length) {
    throw new Error(`${label}.participants must be distinct roles`);
  }
  const options = asArray(debate.options, `${label}.options`).map((entry, index) =>
    asString(entry, `${label}.options[${index}]`),
  );
  if (options.length < 2 || options.length > 6 || new Set(options).size !== options.length) {
    throw new Error(`${label}.options needs 2-6 distinct positions`);
  }
  for (const option of options) {
    if (!OPTION_ID.test(option))
      throw new Error(`${label}.options "${option}" is not a safe identifier`);
  }
  const passOn =
    debate.passOn === undefined
      ? [options[0] as string]
      : asArray(debate.passOn, `${label}.passOn`).map((entry, index) =>
          asString(entry, `${label}.passOn[${index}]`),
        );
  if (passOn.length === 0 || passOn.some((position) => !options.includes(position))) {
    throw new Error(`${label}.passOn must be a non-empty subset of options`);
  }
  const maxRounds = Number(debate.maxRounds ?? 2);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_DEBATE_ROUNDS) {
    throw new Error(`${label}.maxRounds must be an integer between 1 and ${MAX_DEBATE_ROUNDS}`);
  }
  const strategy = String(debate.strategy ?? 'unanimous');
  if (strategy !== 'unanimous' && strategy !== 'majority') {
    throw new Error(`${label}.strategy must be unanimous or majority`);
  }
  const adjudicator =
    debate.adjudicator === undefined
      ? undefined
      : asString(debate.adjudicator, `${label}.adjudicator`);
  for (const name of [...participants, ...(adjudicator ? [adjudicator] : [])]) {
    if (!roles[name]) throw new Error(`${label} references unknown role ${name}`);
    if (!ROLE_ID.test(name))
      throw new Error(`${label} role "${name}" must be a safe identifier (3-64 chars)`);
    if (roles[name]?.output !== undefined) {
      throw new Error(
        `${label} role ${name} must not declare its own output (the debate sets the contract)`,
      );
    }
  }
  if (adjudicator && participants.includes(adjudicator)) {
    throw new Error(`${label}.adjudicator must not also be a participant`);
  }
  let weights: Record<string, number> | undefined;
  if (debate.weights !== undefined) {
    if (strategy !== 'majority') throw new Error(`${label}.weights requires strategy: majority`);
    weights = {};
    for (const [name, value] of Object.entries(asRecord(debate.weights, `${label}.weights`))) {
      if (!participants.includes(name)) {
        throw new Error(`${label}.weights names ${name}, which is not a participant`);
      }
      if (
        !Number.isInteger(value) ||
        (value as number) < 1 ||
        (value as number) > MAX_DEBATE_WEIGHT
      ) {
        throw new Error(
          `${label}.weights.${name} must be an integer between 1 and ${MAX_DEBATE_WEIGHT}`,
        );
      }
      weights[name] = value as number;
    }
  }
  const question =
    debate.question === undefined
      ? 'Choose the best position for the task and justify it.'
      : asString(debate.question, `${label}.question`);
  if (question.length > 500) throw new Error(`${label}.question is too long`);
  return {
    participants,
    options,
    passOn,
    maxRounds,
    strategy,
    ...(adjudicator ? { adjudicator } : {}),
    ...(weights ? { weights } : {}),
    question,
  };
}

/** Debate participants (and the adjudicator) must not share an independence group. */
function checkDebateIndependence(
  debates: Readonly<Record<string, DebateSpec>>,
  roles: Readonly<Record<string, RoleSpec>>,
  bindings: Readonly<Record<string, BindingSpec>>,
): void {
  for (const [nodeId, debate] of Object.entries(debates)) {
    const members = [...debate.participants, ...(debate.adjudicator ? [debate.adjudicator] : [])];
    for (const [index, first] of members.entries()) {
      const firstGroups = new Set(groupsOf(roles[first] as RoleSpec, bindings));
      for (const second of members.slice(index + 1)) {
        const shared = groupsOf(roles[second] as RoleSpec, bindings).find((group) =>
          firstGroups.has(group),
        );
        if (shared !== undefined) {
          throw new Error(
            `DEBATE node ${nodeId}: roles ${first} and ${second} are not independent (shared group "${shared}"); ` +
              'a debate needs different models/providers, or waive with independence.reason',
          );
        }
      }
    }
  }
}

const COMMAND_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function parseCommand(raw: unknown, nodeId: string): CommandAction {
  if (raw === undefined) throw new Error(`COMMAND node ${nodeId} requires a command spec`);
  const command = asRecord(raw, `nodes[${nodeId}].command`);
  const action = asString(command.action, `nodes[${nodeId}].command.action`);
  if (action === 'diff') return { action };
  if (action === 'commit') {
    const message = asString(command.message, `nodes[${nodeId}].command.message`).trim();
    if (message.length < 3 || message.length > 200 || /[\u0000-\u001f]/.test(message)) {
      throw new Error(`nodes[${nodeId}].command.message must be a single line of 3-200 characters`);
    }
    const branchPrefix = String(command.branchPrefix ?? 'fh/run');
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,60}$/.test(branchPrefix) ||
      branchPrefix.includes('..') ||
      branchPrefix.endsWith('/')
    ) {
      throw new Error(`nodes[${nodeId}].command.branchPrefix is not a safe branch prefix`);
    }
    return { action, message, branchPrefix };
  }
  if (action === 'apply-changes') {
    return { action, from: asString(command.from, `nodes[${nodeId}].command.from`) };
  }
  if (action === 'run') {
    const id = asString(command.id, `nodes[${nodeId}].command.id`);
    if (!COMMAND_ID.test(id)) {
      throw new Error(
        `nodes[${nodeId}].command.id must be a registered command id (lowercase, digits, "-")`,
      );
    }
    const timeoutMs = Number(command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
    return { action, id, timeoutMs: parseTimeout(timeoutMs, `nodes[${nodeId}].command.timeoutMs`) };
  }
  throw new Error(`nodes[${nodeId}].command.action must be apply-changes, run, diff or commit`);
}

function parsePricing(raw: unknown, label: string): Pricing {
  const pricing = asRecord(raw, label);
  const read = (key: 'inputPerMTokUsd' | 'outputPerMTokUsd'): number => {
    const value = pricing[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`${label}.${key} must be a non-negative number (use 0 for local models)`);
    }
    return value;
  };
  return { inputPerMTokUsd: read('inputPerMTokUsd'), outputPerMTokUsd: read('outputPerMTokUsd') };
}

function parseTimeout(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 1_000 || (value as number) > 3_600_000) {
    throw new Error(`${label} must be an integer between 1000 and 3600000`);
  }
  return value as number;
}

function parseLimits(raw: unknown, label: string, allowWallClock: boolean): BudgetLimits {
  const limits = asRecord(raw, label);
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(limits)) {
    const integer = key === 'maxTokens' || key === 'maxModelCalls' || key === 'maxWallClockMs';
    if (!['maxTokens', 'maxModelCalls', 'maxCostUsd', 'maxWallClockMs'].includes(key)) {
      throw new Error(`${label} has unknown limit "${key}"`);
    }
    if (key === 'maxWallClockMs' && !allowWallClock) {
      throw new Error(`${label}.maxWallClockMs is only valid for the run scope`);
    }
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (integer && !Number.isInteger(value))
    ) {
      throw new Error(`${label}.${key} must be a positive ${integer ? 'integer' : 'number'}`);
    }
    out[key] = value;
  }
  return out as BudgetLimits;
}

function parseBudget(
  raw: unknown,
  roles: Readonly<Record<string, RoleSpec>>,
  bindings: Readonly<Record<string, BindingSpec>>,
  providers: Readonly<Record<string, ProviderSpec>>,
): BudgetSpec {
  const budget = asRecord(raw ?? {}, 'budget');
  for (const key of Object.keys(budget)) {
    if (!['run', 'roles', 'providers', 'warnAt'].includes(key)) {
      throw new Error(`budget has unknown key "${key}"`);
    }
  }
  const warnAt = Number(budget.warnAt ?? DEFAULT_WARN_AT);
  if (!Number.isFinite(warnAt) || warnAt <= 0 || warnAt > 1) {
    throw new Error('budget.warnAt must be a number in (0, 1]');
  }
  const run = budget.run === undefined ? undefined : parseLimits(budget.run, 'budget.run', true);
  const roleLimits: Record<string, BudgetLimits> = {};
  for (const [name, value] of Object.entries(asRecord(budget.roles ?? {}, 'budget.roles'))) {
    if (!roles[name]) throw new Error(`budget.roles references unknown role ${name}`);
    roleLimits[name] = parseLimits(value, `budget.roles.${name}`, false);
  }

  const providerLimits: Record<string, BudgetLimits> = {};
  for (const [name, value] of Object.entries(
    asRecord(budget.providers ?? {}, 'budget.providers'),
  )) {
    if (!providers[name]) throw new Error(`budget.providers references unknown provider ${name}`);
    providerLimits[name] = parseLimits(value, `budget.providers.${name}`, false);
  }

  // Unknown price + a cost limit = unknown spend: refuse to load instead of guessing (fail-closed).
  const priced = (roleName: string): boolean => {
    const role = roles[roleName] as RoleSpec;
    return role.bindings
      ? role.bindings.every((id) => bindings[id]?.pricing !== undefined)
      : role.pricing !== undefined;
  };
  if (run?.maxCostUsd !== undefined) {
    const unpriced = Object.keys(roles).filter((name) => !priced(name));
    if (unpriced.length > 0) {
      throw new Error(
        `budget.run.maxCostUsd requires pricing for every role; missing for: ${unpriced.join(', ')}`,
      );
    }
  }
  for (const [name, limits] of Object.entries(roleLimits)) {
    if (limits.maxCostUsd !== undefined && !priced(name)) {
      throw new Error(`budget.roles.${name}.maxCostUsd requires pricing for role ${name}`);
    }
  }
  for (const [name, limits] of Object.entries(providerLimits)) {
    if (limits.maxCostUsd === undefined) continue;
    const through = Object.values(bindings).filter((binding) => binding.provider === name);
    if (through.length === 0 || through.some((binding) => binding.pricing === undefined)) {
      throw new Error(
        `budget.providers.${name}.maxCostUsd requires every binding on provider ${name} to declare pricing`,
      );
    }
  }
  return {
    ...(run ? { run } : {}),
    roles: roleLimits,
    ...(Object.keys(providerLimits).length > 0 ? { providers: providerLimits } : {}),
    warnAt,
  };
}

function parseMockVerdict(value: unknown, provider: string): VerdictValue {
  if (value !== 'PASS' && value !== 'FAIL' && value !== 'NEEDS_HUMAN') {
    throw new Error(`providers.${provider}.mockVerdict must be PASS, FAIL or NEEDS_HUMAN`);
  }
  return value;
}

function parseOutputSpec(raw: unknown, role: string): OutputSpec {
  const output = asRecord(raw, `roles.${role}.output`);
  const type = asString(output.type, `roles.${role}.output.type`);
  const repair = (): number => {
    const attempts = Number(output.repairAttempts ?? DEFAULT_REPAIR_ATTEMPTS);
    if (!Number.isInteger(attempts) || attempts < 0 || attempts > MAX_REPAIR_ATTEMPTS) {
      throw new Error(
        `roles.${role}.output.repairAttempts must be an integer between 0 and ${MAX_REPAIR_ATTEMPTS}`,
      );
    }
    return attempts;
  };
  if (type === 'text') return { type };
  if (type === 'verdict' || type === 'changes') return { type, repairAttempts: repair() };
  if (type === 'json') {
    return {
      type,
      schema: parseSchemaLite(output.schema, `roles.${role}.output.schema`),
      repairAttempts: repair(),
    };
  }
  throw new Error(`roles.${role}.output.type must be text, verdict, changes or json`);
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
