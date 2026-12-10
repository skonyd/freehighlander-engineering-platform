import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import {
  AnthropicProviderAdapter,
  GeminiProviderAdapter,
  OpenAiCompatibleProviderAdapter,
} from '../../../packages/model-runtime/dist/index.js';
import { parseDataPolicyYaml } from '../../../packages/governance/dist/index.js';
import { SqliteTelemetryStore } from '../../../packages/persistence/dist/index.js';
import {
  MockProviderAdapter,
  applyRoleOverrides,
  buildNodeApprovalRequest,
  contextBindingOf,
  createNodeRetry,
  createRoleOverride,
  openFileCircuitStore,
  parseRunnableWorkflow,
  readRunState,
  reassignRoleInState,
  recordOperatorDecision,
  retryNodeInState,
  runWorkflow,
  signDecision,
  withDecision,
  writeRunState,
} from '../../../packages/runner/dist/index.js';
import { cliProvider, loadCliRegistry } from './fh-cli-providers.mjs';
import { constrainByProjectBudget, recordUsage } from './fh-project-budget.mjs';
import { parseInitArgs } from './fh-templates.mjs';
import { createMemoryPort } from './fh-memory.mjs';
import { createRepoContextPort, loadRepoAccessPolicy, repoAccessFor } from './fh-repo-context.mjs';
import {
  createLocalWorkspacePort,
  formatWorkspaceHint,
  loadCommandRegistry,
} from './fh-workspace.mjs';
import {
  approverHome,
  loadKey,
  loadTrust,
  obtainEgressGrant,
  promptPassphrase,
  trustedDecisionVerifier,
} from './fh-approver.mjs';
import { JsonlFileEventSink } from '../../../packages/telemetry/dist/index.js';

const USAGE = `usage: fh run <workflow.yaml|json> --task "<text>" [options]
       fh run decide <runId> --node <id> [--approve|--deny --by <name>]
       fh run resume <runId>
       fh run reassign <runId> --role <role> [--to <binding[,binding...]>] --reason "<why, 10+ chars>"
       (without --to the role keeps its current bindings: a plain retry of its failed nodes)
       fh run reassign <runId> --node <node id> --reason "<why, 10+ chars>"
       (retry one FAILED node and what is blocked behind it; finished work stays as it is)
       fh run circuits [--reset <providerId>|--reset-all]
       fh run usage               (consumption vs .freehighlander/project-budget.yaml)
       fh run check <workflow> [--repo <path>] [--commands <file>] [--allow-remote-egress] [--offline] [--json]
       fh run export-patch <runId> [--out <file>]
       fh run cleanup <runId> [--force]
       fh run verify <runId>      (offline integrity audit of a run)
       fh run lineage <runId> [--json]
       fh run init <template> [--out <file>] | fh run init --list   (start from a ready workflow)
       fh run report <runId> [--json]   (tokens, calls and time per node, with hints)

options:
  --provider mock|openai-compatible   default: mock (offline, deterministic)
  --base-url <url>                    required for openai-compatible
  --db <path>                         default: .freehighlander/runtime/freehighlander.sqlite
  --repo <path>                       git repository COMMAND nodes work on (default: this repository)
  --commands <file>                   operator command registry (default: .freehighlander/commands.yaml)
  --allow-remote-egress --by <approver>  signed operator override (asks your passphrase) for INTERNAL data leaving this machine
  --ignore-project-budget "<reason>"   run although the project budget window is used up (reason is recorded)
  --json                              print the full result as JSON

env:
  FH_PROVIDER_API_KEY                 API key for openai-compatible (never passed as an argument)
  FH_PROVIDER_API_KEY_<PROVIDER_ID>   per-provider key for providers declared in the workflow file`;

export function parseFhRunArgs(argv) {
  if (argv[0] === 'usage' && argv.length === 1) return { command: 'usage' };
  if (argv[0] === 'circuits') return parseCircuitsArgs(argv);
  if (argv[0] === 'check') return parseCheckArgs(argv);
  if (argv[0] === 'export-patch') return parseExportArgs(argv);
  if (argv[0] === 'cleanup') return parseCleanupArgs(argv);
  if (argv[0] === 'init') return parseInitArgs(argv);
  if (argv[0] === 'verify' || argv[0] === 'lineage' || argv[0] === 'report') {
    return parseAuditArgs(argv);
  }
  if (argv[0] === 'reassign') return parseReassignArgs(argv);
  if (argv[0] === 'decide' || argv[0] === 'resume') return parseSubcommand(argv);
  const options = { provider: 'mock', json: false };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--allow-remote-egress') {
      options.allowRemoteEgress = true;
    } else if (
      [
        '--task',
        '--provider',
        '--base-url',
        '--db',
        '--repo',
        '--commands',
        '--by',
        '--ignore-project-budget',
      ].includes(arg)
    ) {
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      options[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new Error(`workflow file is required\n${USAGE}`);
  if (!options.task?.trim()) throw new Error(`--task is required\n${USAGE}`);
  if (!['mock', 'openai-compatible'].includes(options.provider)) {
    throw new Error('--provider must be mock or openai-compatible');
  }
  if (options.provider === 'openai-compatible' && !options.baseUrl) {
    throw new Error('--base-url is required for the openai-compatible provider');
  }
  if (options.allowRemoteEgress && !options.by) {
    throw new Error('--allow-remote-egress requires --by <approver id> (a signed override)');
  }
  return { ...options, file: positional[0] };
}

function parseCheckArgs(argv) {
  const parsed = { command: 'check', json: false, offline: false };
  const positional = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') parsed.json = true;
    else if (arg === '--offline') parsed.offline = true;
    else if (arg === '--allow-remote-egress') parsed.allowRemoteEgress = true;
    else if (arg === '--repo' || arg === '--commands') {
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      parsed[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(`workflow file is required\n${USAGE}`);
  return { ...parsed, file: positional[0] };
}

function parseAuditArgs(argv) {
  const [command, runId, ...rest] = argv;
  if (!runId || runId.startsWith('--')) throw new Error(`run id is required\n${USAGE}`);
  const parsed = { command, runId, json: false };
  for (const arg of rest) {
    if (arg === '--json' && (command === 'lineage' || command === 'report')) parsed.json = true;
    else throw new Error(`unknown option ${arg}\n${USAGE}`);
  }
  return parsed;
}

function parseReassignArgs(argv) {
  const [, runId, ...rest] = argv;
  if (!runId || runId.startsWith('--'))
    throw new Error(`run id is required
${USAGE}`);
  const parsed = { command: 'reassign', runId };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!['--role', '--node', '--to', '--reason'].includes(arg)) {
      throw new Error(`unknown option ${arg}
${USAGE}`);
    }
    const value = rest[(index += 1)];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
    parsed[arg.slice(2)] = value;
  }
  if (!parsed.reason)
    throw new Error(`--reason is required
${USAGE}`);
  if ((parsed.role === undefined) === (parsed.node === undefined)) {
    throw new Error(`give exactly one of --role or --node
${USAGE}`);
  }
  if (parsed.node !== undefined && parsed.to !== undefined) {
    throw new Error(`--node retries with the node's current bindings; --to needs --role
${USAGE}`);
  }
  return parsed;
}

function parseCleanupArgs(argv) {
  const [, runId, ...rest] = argv;
  if (!runId || runId.startsWith('--')) throw new Error(`run id is required\n${USAGE}`);
  const parsed = { command: 'cleanup', runId, force: false };
  for (const arg of rest) {
    if (arg !== '--force') throw new Error(`unknown option ${arg}\n${USAGE}`);
    parsed.force = true;
  }
  return parsed;
}

function parseExportArgs(argv) {
  const [, runId, ...rest] = argv;
  if (!runId || runId.startsWith('--')) throw new Error(`run id is required\n${USAGE}`);
  const parsed = { command: 'export-patch', runId };
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] !== '--out') throw new Error(`unknown option ${rest[index]}\n${USAGE}`);
    const value = rest[(index += 1)];
    if (value === undefined || value.startsWith('--')) throw new Error('--out requires a value');
    parsed.out = value;
  }
  return parsed;
}

function parseCircuitsArgs(argv) {
  const parsed = { command: 'circuits' };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--reset-all') {
      parsed.resetAll = true;
    } else if (arg === '--reset') {
      const value = argv[(index += 1)];
      if (value === undefined || value.startsWith('--'))
        throw new Error('--reset requires a value');
      parsed.reset = value;
    } else {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    }
  }
  if (parsed.reset && parsed.resetAll) throw new Error('choose either --reset or --reset-all');
  return parsed;
}

function parseSubcommand(argv) {
  const [command, runId, ...rest] = argv;
  if (!runId || runId.startsWith('--')) throw new Error(`run id is required\n${USAGE}`);
  const parsed = { command, runId, provider: 'mock', json: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--approve' || arg === '--deny') {
      if (parsed.decision) throw new Error('choose either --approve or --deny');
      parsed.decision = arg === '--approve' ? 'APPROVE' : 'DENY';
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--allow-remote-egress') {
      parsed.allowRemoteEgress = true;
    } else if (
      ['--node', '--by', '--provider', '--base-url', '--db', '--repo', '--commands'].includes(arg)
    ) {
      const value = rest[(index += 1)];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      parsed[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    }
  }
  if (command === 'decide' && !parsed.node) throw new Error('--node is required for decide');
  if (command === 'resume' && parsed.allowRemoteEgress && !parsed.by) {
    throw new Error('--allow-remote-egress requires --by <approver id> (a signed override)');
  }
  if (command === 'resume' && parsed.provider === 'openai-compatible' && !parsed.baseUrl) {
    throw new Error('--base-url is required for the openai-compatible provider');
  }
  return parsed;
}

export function isLocalEndpoint(baseUrl) {
  const host = new URL(baseUrl).hostname;
  return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
}

async function readWorkflowDocument(file) {
  const text = await readFile(file, 'utf8');
  return file.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
}

/** `overrides` are operator role reassignments recorded in the run state (see `fh run reassign`). */
export async function loadWorkflowFile(file, overrides) {
  return parseRunnableWorkflow(applyRoleOverrides(await readWorkflowDocument(file), overrides));
}

export async function executeFhRun({
  parsed,
  root,
  env = process.env,
  now,
  signal,
  readPassphrase = promptPassphrase,
}) {
  const loaded = await loadWorkflowFile(path.resolve(root, parsed.file));
  if (parsed.ignoreProjectBudget !== undefined && parsed.ignoreProjectBudget.trim().length < 10) {
    throw new Error('--ignore-project-budget needs a reason of at least 10 characters');
  }
  const { spec } = await constrainByProjectBudget({
    root,
    spec: loaded,
    ...(parsed.ignoreProjectBudget ? { override: parsed.ignoreProjectBudget } : {}),
  });
  const dataPolicy = parseDataPolicyYaml(
    await readFile(path.join(root, '.freehighlander', 'data-policy.yaml'), 'utf8'),
  );
  const runtimeDir = path.join(root, '.freehighlander', 'runtime');

  let provider;
  let remote = false;
  if (parsed.provider === 'mock') {
    provider = new MockProviderAdapter();
  } else {
    remote = !isLocalEndpoint(parsed.baseUrl);
    provider = new OpenAiCompatibleProviderAdapter('openai-compatible', {
      baseUrl: parsed.baseUrl,
      modelLocality: remote ? 'REMOTE' : 'LOCAL',
      ...(env.FH_PROVIDER_API_KEY ? { apiKey: env.FH_PROVIDER_API_KEY } : {}),
    });
  }

  const providers = buildNamedProviders(spec.providers, env, await loadCliRegistry(root));
  const workspace = await workspaceFor({ spec, parsed, root, env });
  const egressGrant = parsed.allowRemoteEgress
    ? await obtainEgressGrant({
        by: parsed.by,
        root,
        env,
        readPassphrase,
        workflowHash: spec.workflow.workflowHash,
        classification: spec.classification,
      })
    : undefined;
  const circuitStore = await openFileCircuitStore(circuitsFile(root));

  const eventsFile = path.join(runtimeDir, 'events.jsonl');
  const result = await runWorkflow({
    spec,
    task: parsed.task,
    provider,
    providers,
    circuitStore,
    memory: await createMemoryPort({ root }),
    ...(await repoContextOptions({ spec, parsed, root })),
    ...(workspace ? { workspace } : {}),
    sink: new JsonlFileEventSink(eventsFile),
    dataPolicy,
    remote,
    ...(egressGrant ? { policyApproved: true, egressGrant } : {}),
    artifactDir: path.join(runtimeDir, 'artifacts'),
    ...(signal ? { signal } : {}),
    ...(now ? { now } : {}),
  });

  await writeRunState(runsDirectory(root), {
    ...result.state,
    workflowFile: path.resolve(root, parsed.file),
  });
  await recordUsage({
    root,
    spec,
    result,
    ...(parsed.ignoreProjectBudget ? { override: parsed.ignoreProjectBudget } : {}),
  });
  const databasePath = indexRun({ parsed, runtimeDir, eventsFile, env });
  return { result, databasePath, eventsFile };
}

const circuitsFile = (root) => path.join(root, '.freehighlander', 'runtime', 'circuits.json');

/** List circuit-breaker state, or reset it (operator action). */
export async function executeFhCircuits({ parsed, root, nowMs = Date.now() }) {
  const store = await openFileCircuitStore(circuitsFile(root));
  if (parsed.resetAll) await store.reset();
  else if (parsed.reset) await store.reset(parsed.reset);
  return {
    nowMs,
    reset: parsed.resetAll ? 'all' : (parsed.reset ?? null),
    circuits: store.all(),
  };
}

export function formatCircuits({ circuits, nowMs, reset }) {
  const lines = reset ? [`reset: ${reset}`] : [];
  const entries = Object.entries(circuits);
  if (entries.length === 0) lines.push('no circuit state recorded');
  for (const [id, snapshot] of entries) {
    const wait =
      snapshot.state === 'OPEN' && snapshot.nextProbeAtMs !== undefined
        ? `  next probe in ${Math.max(0, Math.ceil((snapshot.nextProbeAtMs - nowMs) / 1000))}s`
        : '';
    lines.push(
      `${id.padEnd(24)} ${snapshot.state.padEnd(9)} failures=${snapshot.consecutiveAvailabilityFailures}${wait}`,
    );
  }
  return lines.join('\n');
}

const runsDirectory = (root) => path.join(root, '.freehighlander', 'runtime', 'runs');

function indexRun({ parsed, runtimeDir, eventsFile, env }) {
  const databasePath =
    parsed.db ?? env.FREEHIGHLANDER_DB ?? path.join(runtimeDir, 'freehighlander.sqlite');
  const store = new SqliteTelemetryStore(databasePath);
  try {
    store.importJsonl(eventsFile);
  } finally {
    store.close();
  }
  return databasePath;
}

async function loadContext(root, state) {
  if (!state.workflowFile) throw new Error('run state has no workflow file recorded');
  const spec = await loadWorkflowFile(state.workflowFile, state.overrides);
  const dataPolicy = parseDataPolicyYaml(
    await readFile(path.join(root, '.freehighlander', 'data-policy.yaml'), 'utf8'),
  );
  return { spec, dataPolicy };
}

function approvalRequestFor(spec, state, nodeId) {
  // Same ordering as the runner: predecessor outputs, then the node's own output (e.g. a verdict).
  const ids = [
    ...spec.workflow.definition.edges.filter((edge) => edge.to === nodeId).map((edge) => edge.from),
    nodeId,
  ];
  const upstream = ids.flatMap((id) =>
    state.outputs[id] === undefined ? [] : [{ id, text: state.outputs[id] }],
  );
  return {
    upstream,
    request: buildNodeApprovalRequest({
      runId: state.runId,
      workflowHash: state.workflowHash,
      bindingPlanHashes: state.bindingPlanHashes,
      ...(contextBindingOf(spec, state.contextHash)
        ? { contextHash: contextBindingOf(spec, state.contextHash) }
        : {}),
      riskTier: spec.riskTier,
      nodeId,
      upstream,
    }),
  };
}

/**
 * Review (no decision flag) or record a signed operator decision for a halted HUMAN node.
 * `--by` is a trusted approver id; the decision is signed with that approver's passphrase-protected
 * key, so only someone who can type the passphrase can approve or deny.
 */
export async function executeFhDecide({
  parsed,
  root,
  env = process.env,
  readPassphrase = promptPassphrase,
}) {
  const state = await readRunState(runsDirectory(root), parsed.runId);
  const { spec } = await loadContext(root, state);
  const pending = state.pendingHuman[parsed.node];
  if (!pending || state.states[parsed.node] !== 'HUMAN_REQUIRED') {
    throw new Error(`node ${parsed.node} is not awaiting a human decision`);
  }
  const { request, upstream } = approvalRequestFor(spec, state, parsed.node);
  if (request.requestHash !== pending.requestHash) {
    throw new Error('approval request no longer matches the run state (stale evidence)');
  }
  if (!parsed.decision) return { recorded: false, request, upstream, state };
  if (!parsed.by) throw new Error('--by <approver id> is required to record a decision');

  const trust = await loadTrust(root);
  if (!trust.trusted.has(parsed.by)) {
    throw new Error(`approver ${parsed.by} is not trusted (see: fh approver list)`);
  }
  const privateKey = await loadKey(
    approverHome(env),
    parsed.by,
    readPassphrase,
    'Passphrase for approver',
  );
  const decision = signDecision(
    privateKey,
    recordOperatorDecision(request, parsed.by, parsed.decision),
  );
  const verification = trustedDecisionVerifier(trust)(request, decision);
  if (!verification.ok)
    throw new Error(`signed decision failed verification: ${verification.reason}`);
  await writeRunState(runsDirectory(root), withDecision(state, parsed.node, decision));
  return { recorded: true, request, upstream, decision, state };
}

export function formatDecideSummary(outcome, parsed) {
  if (outcome.recorded) {
    return [
      `recorded ${outcome.decision.decision} for node ${parsed.node} by ${outcome.decision.approverId}`,
      `decisionHash=${outcome.decision.decisionHash}`,
      `continue: npm run fh -- run resume ${parsed.runId}`,
    ].join('\n');
  }
  return [
    `node ${parsed.node} of run ${parsed.runId} awaits a human decision`,
    `risk=${outcome.request.riskTier}  requestHash=${outcome.request.requestHash.slice(0, 16)}  evidenceHash=${outcome.request.evidenceHash.slice(0, 16)}`,
    '--- reviewed output ---',
    ...outcome.upstream.map((entry) => `[${entry.id}]\n${entry.text}`),
    '--- end ---',
    `decide: npm run fh -- run decide ${parsed.runId} --node ${parsed.node} --approve|--deny --by <approver id>  (asks for your passphrase)`,
  ].join('\n');
}

/**
 * Hands a role to other bindings declared in the workflow and makes its failed/blocked nodes runnable
 * again; `fh run resume` then continues. Re-validates the whole workflow (independence included).
 */
export async function executeFhReassign({ parsed, root, now }) {
  const dir = runsDirectory(root);
  const state = await readRunState(dir, parsed.runId);
  if (!state.workflowFile) throw new Error('run state has no workflow file recorded');
  if (parsed.node !== undefined) {
    const spec = await loadWorkflowFile(state.workflowFile, state.overrides);
    if (spec.workflow.workflowHash !== state.workflowHash) {
      throw new Error('workflow file changed since the run started; retry refused');
    }
    const retry = createNodeRetry({
      nodeId: parsed.node,
      reason: parsed.reason,
      ...(now ? { now } : {}),
    });
    const next = retryNodeInState(state, spec.workflow, retry);
    await writeRunState(dir, next);
    const reset = Object.keys(next.states).filter((id) => next.states[id] !== state.states[id]);
    return { runId: state.runId, retry, reset };
  }
  const retryBindings = parsed.to
    ? undefined
    : (await loadWorkflowFile(state.workflowFile, state.overrides)).roles[parsed.role]?.bindings;
  if (!parsed.to && !retryBindings?.length) {
    throw new Error(`workflow has no role "${parsed.role}" with bindings to retry`);
  }
  const bindings = parsed.to ? parsed.to.split(',').map((id) => id.trim()) : [...retryBindings];
  const override = createRoleOverride({
    role: parsed.role,
    bindings,
    reason: parsed.reason,
    ...(now ? { now } : {}),
  });
  const raw = await readWorkflowDocument(state.workflowFile);
  // Parsing re-runs every workflow check on the result, so an unsafe handover is refused here.
  const spec = parseRunnableWorkflow(
    applyRoleOverrides(raw, [...(state.overrides ?? []), override]),
  );
  if (spec.workflow.workflowHash !== state.workflowHash) {
    throw new Error('workflow file changed since the run started; reassign refused');
  }
  const nodesOfRole = spec.workflow.definition.nodes
    .filter((node) => node.role === parsed.role)
    .map((node) => node.id);
  const next = reassignRoleInState(state, spec.workflow, nodesOfRole, override);
  await writeRunState(dir, next);
  const reset = Object.keys(next.states).filter((id) => next.states[id] !== state.states[id]);
  return { runId: state.runId, override, reset };
}

export const formatReassign = (result) =>
  result.retry
    ? [
        `run ${result.runId}: retry node ${result.retry.nodeId} (same bindings)`,
        `reason: ${result.retry.reason}`,
        `nodes ready to run again: ${result.reset.join(', ') || '(none)'}`,
        `continue: npm run fh -- run resume ${result.runId}`,
      ].join('\n')
    : [
        `run ${result.runId}: role ${result.override.role} -> ${result.override.bindings.join(', ')}`,
        `reason: ${result.override.reason}`,
        `nodes ready to run again: ${result.reset.join(', ') || '(none)'}`,
        `continue: npm run fh -- run resume ${result.runId}`,
      ].join('\n');

export async function executeFhResume({
  parsed,
  root,
  env = process.env,
  signal,
  readPassphrase = promptPassphrase,
}) {
  const state = await readRunState(runsDirectory(root), parsed.runId);
  const { spec, dataPolicy } = await loadContext(root, state);
  const providers = buildNamedProviders(spec.providers, env, await loadCliRegistry(root));
  const workspace = await workspaceFor({ spec, parsed, root, env });
  const egressGrant = parsed.allowRemoteEgress
    ? await obtainEgressGrant({
        by: parsed.by,
        root,
        env,
        readPassphrase,
        workflowHash: spec.workflow.workflowHash,
        classification: spec.classification,
      })
    : undefined;
  const runtimeDir = path.join(root, '.freehighlander', 'runtime');

  let provider = new MockProviderAdapter();
  let remote = false;
  if (parsed.provider === 'openai-compatible') {
    remote = !isLocalEndpoint(parsed.baseUrl);
    provider = new OpenAiCompatibleProviderAdapter('openai-compatible', {
      baseUrl: parsed.baseUrl,
      modelLocality: remote ? 'REMOTE' : 'LOCAL',
      ...(env.FH_PROVIDER_API_KEY ? { apiKey: env.FH_PROVIDER_API_KEY } : {}),
    });
  }

  const eventsFile = path.join(runtimeDir, 'events.jsonl');
  const result = await runWorkflow({
    spec,
    task: state.task,
    provider,
    providers,
    circuitStore: await openFileCircuitStore(circuitsFile(root)),
    memory: await createMemoryPort({ root }),
    ...(await repoContextOptions({ spec, parsed, root })),
    ...(workspace ? { workspace } : {}),
    sink: new JsonlFileEventSink(eventsFile),
    dataPolicy,
    remote,
    ...(egressGrant ? { policyApproved: true, egressGrant } : {}),
    artifactDir: path.join(runtimeDir, 'artifacts'),
    ...(signal ? { signal } : {}),
    verifyDecision: trustedDecisionVerifier(await loadTrust(root)),
    resume: state,
  });
  await writeRunState(runsDirectory(root), { ...result.state, workflowFile: state.workflowFile });
  await recordUsage({ root, spec, result });
  const databasePath = indexRun({ parsed, runtimeDir, eventsFile, env });
  return { result, databasePath, eventsFile };
}

/** Repo snapshots are wired only for workflows that ask for them; the operator policy decides who may receive them. */
async function repoContextOptions({ spec, parsed, root }) {
  if (Object.keys(spec.repoContexts ?? {}).length === 0) return {};
  const policy = await loadRepoAccessPolicy(root);
  return {
    repoContext: createRepoContextPort({ repo: path.resolve(root, parsed.repo ?? '.'), policy }),
    repoAccess: repoAccessFor(policy),
  };
}

async function workspaceFor({ spec, parsed, root, env }) {
  if (Object.keys(spec.commands).length === 0) return undefined;
  const registry = await loadCommandRegistry(
    path.resolve(root, parsed.commands ?? path.join('.freehighlander', 'commands.yaml')),
  );
  return createLocalWorkspacePort({ root, repoPath: parsed.repo ?? '.', registry, env });
}

/** Per-provider key (FH_PROVIDER_API_KEY_<ID>), falling back to the shared FH_PROVIDER_API_KEY. */
export function providerApiKey(id, env = process.env) {
  const specific = `FH_PROVIDER_API_KEY_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return { name: specific, value: env[specific] ?? env.FH_PROVIDER_API_KEY };
}

export function buildNamedProviders(specs, env = process.env, cliRegistry = {}) {
  const providers = {};
  for (const [id, definition] of Object.entries(specs)) {
    const key = providerApiKey(id, env);
    if (definition.type === 'mock') {
      providers[id] = {
        adapter: new MockProviderAdapter(
          id,
          definition.failWith,
          definition.mockVerdict,
          definition.mockJson,
        ),
        remote: false,
      };
    } else if (definition.type === 'cli') {
      providers[id] = cliProvider(id, definition, cliRegistry, env);
    } else if (definition.type === 'openai-compatible') {
      const remote = !isLocalEndpoint(definition.baseUrl);
      providers[id] = {
        adapter: new OpenAiCompatibleProviderAdapter(id, {
          baseUrl: definition.baseUrl,
          modelLocality: remote ? 'REMOTE' : 'LOCAL',
          ...(key.value ? { apiKey: key.value } : {}),
        }),
        remote,
      };
    } else {
      // gemini / anthropic: hosted APIs that always need a key
      if (!key.value) {
        throw new Error(
          `provider ${id} (${definition.type}) needs an API key: set ${key.name} (or FH_PROVIDER_API_KEY)`,
        );
      }
      const remote = definition.baseUrl ? !isLocalEndpoint(definition.baseUrl) : true;
      const Adapter =
        definition.type === 'gemini' ? GeminiProviderAdapter : AnthropicProviderAdapter;
      providers[id] = {
        adapter: new Adapter(id, {
          apiKey: key.value,
          ...(definition.baseUrl ? { baseUrl: definition.baseUrl } : {}),
        }),
        remote,
      };
    }
  }
  return providers;
}

export function formatRunSummary({ result, databasePath }) {
  const lines = [
    `run ${result.runId}  status=${result.status}  workflow=${result.workflowHash.slice(0, 12)}`,
  ];
  for (const node of result.nodes) {
    const note = node.detail ? `  (${node.detail})` : '';
    const artifact = node.artifactPath ? `  -> ${node.artifactPath}` : '';
    lines.push(`  ${node.state.padEnd(14)} ${node.nodeId}${note}${artifact}`);
  }
  for (const node of result.nodes.filter((entry) => entry.state === 'HUMAN_REQUIRED')) {
    lines.push(`review:  npm run fh -- run decide ${result.runId} --node ${node.nodeId}`);
  }
  const budget = result.state.budget;
  if (budget) {
    lines.push(
      `budget:  calls=${budget.calls} tokens=${budget.tokens} cost=$${budget.costUsd} elapsed=${Math.round(budget.elapsedMs / 1000)}s`,
    );
  }
  const workspaceHint = formatWorkspaceHint(result.state);
  if (workspaceHint) lines.push(workspaceHint);
  if (result.status === 'CANCELLED') {
    lines.push(`cancelled: continue with  npm run fh -- run resume ${result.runId}`);
  }
  lines.push(`inspect: npm run inspect:run -- --run ${result.runId} --db ${databasePath}`);
  lines.push('dashboard: npm run dashboard:start');
  return lines.join('\n');
}

export function runExitCode(status) {
  if (status === 'COMPLETED') return 0;
  if (status === 'CANCELLED') return 130;
  return status === 'FAILED' ? 1 : 2;
}
