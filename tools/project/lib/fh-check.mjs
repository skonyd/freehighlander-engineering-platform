import { cliProvider, loadCliRegistry } from './fh-cli-providers.mjs';
import { hintFor, hintsFor } from './fh-check-hints.mjs';
import { execFile } from 'node:child_process';
import { readFile, realpath, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  AnthropicProviderAdapter,
  GeminiProviderAdapter,
  OpenAiCompatibleProviderAdapter,
} from '../../../packages/model-runtime/dist/index.js';
import {
  evaluateProviderEgress,
  parseDataPolicyYaml,
} from '../../../packages/governance/dist/index.js';
import {
  REPO_ACCESS_RANK as RANK,
  openFileCircuitStore,
  readRunState,
} from '../../../packages/runner/dist/index.js';
import { committedTrustRoot, loadTrust } from './fh-approver.mjs';
import { isLocalEndpoint, loadWorkflowFile, providerApiKey } from './fh-run.mjs';
import { createMemoryPort } from './fh-memory.mjs';
import { loadRepoAccessPolicy, repoAccessFor } from './fh-repo-context.mjs';
import { loadCommandRegistry } from './fh-workspace.mjs';

const execFileAsync = promisify(execFile);

async function gitHead(repoPath) {
  try {
    const top = await realpath(repoPath);
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: top,
    });
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: top });
    return { head: stdout.trim(), dirty: status.trim().length > 0 };
  } catch {
    return undefined;
  }
}

function adapterFor(id, definition, key, cliRegistry, env) {
  if (definition.type === 'cli') return cliProvider(id, definition, cliRegistry, env).adapter;
  const options = { apiKey: key, ...(definition.baseUrl ? { baseUrl: definition.baseUrl } : {}) };
  if (definition.type === 'anthropic') return new AnthropicProviderAdapter(id, options);
  if (definition.type === 'gemini') return new GeminiProviderAdapter(id, options);
  return new OpenAiCompatibleProviderAdapter(id, {
    baseUrl: definition.baseUrl,
    ...(key ? { apiKey: key } : {}),
  });
}

/**
 * Preflight: validates a workflow against everything a real run needs, without calling a model or
 * touching the repository. `--online` additionally pings each hosted/local provider's health endpoint.
 */
export async function executeFhCheck({ parsed, root, env = process.env, health = true }) {
  const errors = [];
  const warnings = [];
  const spec = await loadWorkflowFile(path.resolve(root, parsed.file));
  const workflow = spec.workflow.definition;

  const dataPolicy = parseDataPolicyYaml(
    await readFile(path.join(root, '.freehighlander', 'data-policy.yaml'), 'utf8'),
  );

  // providers: keys, locality, egress verdict, optional health
  const cliRegistry = await loadCliRegistry(root);
  const providers = [];
  for (const [id, definition] of Object.entries(spec.providers)) {
    const key = providerApiKey(id, env);
    const needsKey = definition.type === 'gemini' || definition.type === 'anthropic';
    const cliEntry = definition.type === 'cli' ? cliRegistry[definition.cli] : undefined;
    if (definition.type === 'cli' && !cliEntry) {
      errors.push(
        `provider ${id}: cli "${definition.cli}" is not in .freehighlander/cli-providers.yaml`,
      );
      continue;
    }
    const remote =
      definition.type === 'mock'
        ? false
        : cliEntry
          ? cliEntry.locality === 'REMOTE'
          : definition.baseUrl
            ? !isLocalEndpoint(definition.baseUrl)
            : true;
    const egress = evaluateProviderEgress(dataPolicy, {
      classification: spec.classification,
      remote,
      policyApproved: parsed.allowRemoteEgress === true,
      providerBindingApproved: false,
    });
    const entry = {
      id,
      type: definition.type,
      locality: remote ? 'remote' : 'local',
      keyPresent: key.value ? true : needsKey ? false : null,
      egress: egress.allowed ? 'allowed' : `denied (${egress.reason})`,
      health: 'not checked',
    };
    if (needsKey && !key.value)
      errors.push(`provider ${id}: set ${key.name} (or FH_PROVIDER_API_KEY)`);
    if (!egress.allowed) {
      errors.push(
        `provider ${id}: egress denied for ${spec.classification} data — ${egress.reason}` +
          (remote && spec.classification === 'INTERNAL'
            ? ' (approve with: --allow-remote-egress --by <approver id>)'
            : ''),
      );
    }
    if (health && definition.type !== 'mock' && !(needsKey && !key.value)) {
      try {
        const result = await adapterFor(id, definition, key.value, cliRegistry, env).health();
        entry.health = result.available
          ? 'ok'
          : `unavailable${result.detail ? ` (${result.detail})` : ''}`;
        if (!result.available) warnings.push(`provider ${id} health check failed: ${entry.health}`);
      } catch (error) {
        entry.health = `error (${error.message})`;
        warnings.push(`provider ${id} health check errored`);
      }
    }
    providers.push(entry);
  }

  // roles → candidates
  const roles = Object.entries(spec.roles).map(([name, role]) => ({
    name,
    output: role.output?.type ?? 'text',
    candidates: role.bindings
      ? role.bindings.map((id) => {
          const binding = spec.bindings[id];
          return `${id} → ${binding.provider}/${binding.model}`;
        })
      : [`direct → ${role.model}`],
  }));
  const usesDirect = Object.values(spec.roles).some((role) => !role.bindings);
  if (usesDirect) {
    warnings.push(
      'roles with a direct `model` use the CLI default provider (--provider, default: mock)',
    );
  }

  // commands / workspace
  const commandNodes = Object.entries(spec.commands);
  const workspace = { used: commandNodes.length > 0 };
  if (workspace.used) {
    const registry = await loadCommandRegistry(
      path.resolve(root, parsed.commands ?? path.join('.freehighlander', 'commands.yaml')),
    );
    const registered = new Set(registry.commands.map((command) => command.id));
    workspace.registered = [...registered];
    for (const [nodeId, command] of commandNodes) {
      if (command.action === 'run' && !registered.has(command.id)) {
        errors.push(`node ${nodeId}: command "${command.id}" is not in the command registry`);
      }
    }
    const repoPath = path.resolve(root, parsed.repo ?? '.');
    const head = await gitHead(repoPath);
    workspace.repository = repoPath;
    if (!head) {
      errors.push(`--repo ${repoPath} is not a git repository with a commit`);
    } else {
      workspace.head = head.head;
      if (head.dirty) {
        warnings.push(
          'target repository has uncommitted changes; the worktree starts from HEAD and will not include them',
        );
      }
    }
  }

  // A human decision is bound to the outputs of the node's DIRECT predecessors (plus its own output).
  // Evidence produced further upstream (diff, test results) must be wired in, or the approver only sees
  // a model's summary of it.
  for (const human of workflow.nodes.filter((node) => node.kind === 'HUMAN')) {
    const direct = new Set(
      workflow.edges.filter((edge) => edge.to === human.id).map((edge) => edge.from),
    );
    const seen = new Set();
    const queue = [...direct];
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const command = spec.commands[id];
      if (command && (command.action === 'diff' || command.action === 'run') && !direct.has(id)) {
        warnings.push(
          `human node ${human.id} does not directly include the ${command.action} evidence of node ${id}: add { from: ${id}, to: ${human.id} } so the approver sees it, not just a model's summary`,
        );
      }
      for (const edge of workflow.edges.filter((entry) => entry.to === id)) queue.push(edge.from);
    }
  }

  // approvals
  const needsHuman =
    workflow.nodes.some((node) => node.kind === 'HUMAN') ||
    Object.values(spec.roles).some((role) => role.output?.type === 'verdict');
  const trust = await loadTrust(root);
  const approvers = { trusted: [...trust.trusted.keys()], errors: trust.errors };
  if (needsHuman && approvers.trusted.length === 0) {
    errors.push(
      'the workflow can require a human decision but no trusted approver exists (run: fh approver init --id <name>)',
    );
  }
  for (const problem of trust.errors) warnings.push(`approver trust store: ${problem}`);
  if (approvers.trusted.length > 0 && !committedTrustRoot(root)) {
    warnings.push(
      'the approver trust store is not committed to git: commit .freehighlander/approvers.json so its root is pinned',
    );
  }

  // project memory requested by nodes
  const memory = { requested: Object.keys(spec.memories).length > 0, tags: {} };
  if (memory.requested) {
    const port = await createMemoryPort({ root });
    const views = await port.entries();
    for (const [nodeId, wanted] of Object.entries(spec.memories)) {
      for (const tag of wanted.tags) {
        const count = views.filter((view) => view.tag === tag).length;
        memory.tags[tag] = count;
        if (count === 0)
          warnings.push(`node ${nodeId}: no verified memory entries for tag "${tag}"`);
      }
    }
    const invalid = Object.values(port.verification.statuses).filter(
      (s) => s === 'INVALID' || s === 'UNTRUSTED',
    ).length;
    if (invalid > 0)
      warnings.push(
        `${invalid} memory entr${invalid === 1 ? 'y is' : 'ies are'} untrusted or invalid and will be ignored`,
      );
  }

  // repository snapshots requested by nodes: every provider that could serve the role must be allowed
  if (Object.keys(spec.repoContexts).length > 0) {
    const access = repoAccessFor(await loadRepoAccessPolicy(root));
    const cliRegistry = await loadCliRegistry(root);
    for (const nodeId of Object.keys(spec.repoContexts)) {
      const roleName = workflow.nodes.find((node) => node.id === nodeId)?.role;
      const role = spec.roles[roleName];
      const providerIds = role?.bindings?.length
        ? role.bindings.map((id) => spec.bindings[id]?.provider)
        : [undefined];
      for (const providerId of providerIds) {
        const definition = providerId === undefined ? undefined : spec.providers[providerId];
        const key =
          definition?.type === 'cli' && definition.cli ? definition.cli : (providerId ?? 'default');
        const wantedMode = spec.repoContexts[nodeId].mode;
        const granted = access(key);
        if ((RANK[granted] ?? 0) < RANK[wantedMode]) {
          errors.push(
            `node ${nodeId}: provider "${key}" may not receive ${wantedMode} repository access (set providers.${key}.mode: ${wantedMode} in .freehighlander/repo-access.yaml)`,
          );
        } else if (wantedMode === 'worktree-read' || wantedMode === 'worktree-write') {
          const entry = cliRegistry[definition?.cli ?? ''];
          const field = wantedMode === 'worktree-write' ? 'worktreeWriteArgs' : 'worktreeReadArgs';
          if (definition?.type !== 'cli' || !entry?.[field]) {
            errors.push(
              `node ${nodeId}: provider "${key}" has no ${wantedMode === 'worktree-write' ? 'worktree_write_args' : 'worktree_read_args'} profile in .freehighlander/cli-providers.yaml`,
            );
          }
          if (wantedMode === 'worktree-write' && spec.roles[roleName]?.output?.type !== 'changes') {
            errors.push(
              `node ${nodeId}: worktree-write needs the role to declare output: { type: changes }`,
            );
          }
        }
      }
    }
  }

  // circuits
  let openCircuits = [];
  try {
    const store = await openFileCircuitStore(
      path.join(root, '.freehighlander', 'runtime', 'circuits.json'),
    );
    openCircuits = Object.entries(store.all())
      .filter(([id, snapshot]) => id in spec.providers && snapshot.state === 'OPEN')
      .map(([id]) => id);
  } catch {
    warnings.push('circuit state file is unreadable (see: fh run circuits)');
  }
  for (const id of openCircuits) warnings.push(`provider ${id} circuit is OPEN (cooling down)`);

  if (!spec.independence.enforce)
    warnings.push(`independence waived: ${spec.independence.waiverReason}`);

  const budget = spec.budget;
  if (!budget.run) warnings.push('no run budget configured (budget.run): spend is unbounded');

  return {
    ok: errors.length === 0,
    workflow: {
      id: workflow.id,
      version: workflow.version,
      hash: spec.workflow.workflowHash,
      nodes: workflow.nodes.length,
      kinds: workflow.nodes.reduce(
        (acc, node) => ({ ...acc, [node.kind]: (acc[node.kind] ?? 0) + 1 }),
        {},
      ),
      classification: spec.classification,
      riskTier: spec.riskTier,
      independence: spec.independence.enforce ? 'enforced' : 'waived',
    },
    providers,
    roles,
    workspace,
    approvers,
    memory,
    budget: budget.run ?? null,
    errors,
    warnings,
    hints: hintsFor([...errors, ...warnings]),
  };
}

export function formatCheck(report) {
  const lines = [
    `workflow ${report.workflow.id}@${report.workflow.version}  hash=${report.workflow.hash.slice(0, 12)}  ` +
      `nodes=${report.workflow.nodes} (${Object.entries(report.workflow.kinds)
        .map(([k, v]) => `${k}×${v}`)
        .join(', ')})`,
    `classification=${report.workflow.classification}  risk=${report.workflow.riskTier}  independence=${report.workflow.independence}`,
    'providers:',
    ...report.providers.map(
      (p) =>
        `  ${p.id.padEnd(16)} ${p.type.padEnd(18)} ${p.locality.padEnd(6)} key=${p.keyPresent === null ? 'n/a' : p.keyPresent ? 'set' : 'MISSING'}  egress=${p.egress}  health=${p.health}`,
    ),
    'roles:',
    ...report.roles.map(
      (r) => `  ${r.name.padEnd(16)} output=${r.output.padEnd(8)} ${r.candidates.join(' | ')}`,
    ),
  ];
  if (report.workspace.used) {
    lines.push(
      `workspace: repo=${report.workspace.repository} head=${(report.workspace.head ?? 'none').slice(0, 12)} commands=[${(report.workspace.registered ?? []).join(', ')}]`,
    );
  }
  lines.push(
    `approvers: ${report.approvers.trusted.length ? report.approvers.trusted.join(', ') : 'none'}`,
  );
  if (report.budget) lines.push(`budget.run: ${JSON.stringify(report.budget)}`);
  for (const warning of report.warnings) {
    lines.push(`warning: ${warning}`);
    const hint = hintFor(warning);
    if (hint) lines.push(`  -> ${hint}`);
  }
  for (const error of report.errors) {
    lines.push(`ERROR: ${error}`);
    const hint = hintFor(error);
    if (hint) lines.push(`  -> ${hint}`);
  }
  lines.push(report.ok ? 'check: OK' : `check: FAILED (${report.errors.length} error(s))`);
  return lines.join('\n');
}

/** Writes the worktree's change as a plain patch, only for runs whose every node passed. */
export async function executeFhExportPatch({ parsed, root }) {
  const runsDir = path.join(root, '.freehighlander', 'runtime', 'runs');
  const state = await readRunState(runsDir, parsed.runId);
  const unfinished = Object.entries(state.states).filter(([, value]) => value !== 'PASSED');
  if (unfinished.length > 0) {
    throw new Error(
      `run ${parsed.runId} is not fully approved: ${unfinished.map(([id, value]) => `${id}=${value}`).join(', ')}`,
    );
  }
  const workspacePath = state.workspace?.workspacePath;
  if (!workspacePath) throw new Error('this run has no workspace to export');
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', 'diff', '--binary', 'HEAD'],
    { cwd: workspacePath, maxBuffer: 16 * 1024 * 1024 },
  );
  if (!stdout.trim()) throw new Error('the workspace has no changes to export');
  const out = path.resolve(
    root,
    parsed.out ??
      path.join('.freehighlander', 'runtime', 'artifacts', parsed.runId, 'change.patch'),
  );
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, stdout, { encoding: 'utf8', mode: 0o600 });
  return {
    out,
    bytes: Buffer.byteLength(stdout),
    repository: state.workspace.repositoryRoot,
    runId: parsed.runId,
  };
}

export function formatExportPatch(result) {
  return [
    `patch written: ${result.out} (${result.bytes} bytes)`,
    `apply it yourself after reviewing:  git -C "${result.repository}" apply --check "${result.out}" && git -C "${result.repository}" apply "${result.out}"`,
  ].join('\n');
}

/** Removes a finished run's git worktree (never the target checkout). */
export async function executeFhCleanup({ parsed, root }) {
  const runsDir = path.join(root, '.freehighlander', 'runtime', 'runs');
  const state = await readRunState(runsDir, parsed.runId);
  const workspace = state.workspace;
  if (!workspace?.workspacePath) throw new Error('this run has no workspace to clean up');
  if (
    !path
      .resolve(workspace.workspacePath)
      .startsWith(path.join(root, '.freehighlander', 'runtime', 'workspaces') + path.sep)
  ) {
    throw new Error('refusing to remove a workspace outside the runtime directory');
  }
  const active = Object.values(state.states).some(
    (value) => value === 'HUMAN_REQUIRED' || value === 'READY' || value === 'PENDING',
  );
  if (active && !parsed.force) {
    throw new Error(
      'the run is not finished (it may still be resumed); pass --force to remove its workspace anyway',
    );
  }
  await execFileAsync('git', ['worktree', 'remove', '--force', workspace.workspacePath], {
    cwd: workspace.repositoryRoot,
  });
  await execFileAsync('git', ['worktree', 'prune'], { cwd: workspace.repositoryRoot });
  return { removed: workspace.workspacePath, runId: parsed.runId };
}

export function formatCleanup(result) {
  return `removed worktree ${result.removed}`;
}
