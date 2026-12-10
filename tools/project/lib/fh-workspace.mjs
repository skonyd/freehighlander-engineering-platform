import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { parse as parseYaml } from 'yaml';

import {
  ActivityRunner,
  AuthorityCapabilityExecutionGate,
  LocalGitWorktreeBackend,
  createGatedLocalGitWriteExecutor,
  createExecutionWorkspaceDescriptor,
  createLocalCommandActivityExecutor,
  evaluateChangeBudget,
} from '../../../apps/control-plane/dist/index.js';
import {
  evaluateSandboxPermission,
  parseSandboxPolicyYaml,
  redactSensitive,
} from '../../../packages/governance/dist/index.js';
import { AuthorityCapabilityStateStore } from '../../../packages/persistence/dist/index.js';
import { MAX_CHANGE_FILE_BYTES } from '../../../packages/runner/dist/index.js';

const execFileAsync = promisify(execFile);
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const COMMAND_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXECUTABLE = /^[A-Za-z0-9._-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OUTPUT_TAIL_CHARS = 4000;
const MAX_DIFF_BYTES = 1024 * 1024;

export const DEFAULT_CHANGE_BUDGET = Object.freeze({
  allowedPathPrefixes: [],
  forbiddenPathPrefixes: ['.git/', '.github/', '.freehighlander/', 'node_modules/'],
  maxChangedFiles: 20,
  maxAddedLines: 2000,
  maxDeletedLines: 2000,
  allowBinary: false,
  allowGenerated: false,
});

export const COMMANDS_USAGE = `Operator-owned command registry (.freehighlander/commands.yaml, reviewed via CODEOWNERS):

schema_version: 1
commands:                       # id -> fixed executable + args; run without a shell
  test: { executable: npm, args: [test] }
inherited_env: [PATH]           # environment variables passed to commands (allowlist)
change_budget:                  # maximum a run may change in the workspace
  allowedPathPrefixes: [src/, test/]   # empty = anywhere not forbidden
  forbiddenPathPrefixes: [.git/, .github/, .freehighlander/, node_modules/]
  maxChangedFiles: 20
  maxAddedLines: 2000
  maxDeletedLines: 2000`;

/** Loads and validates the operator's command registry. A missing file means: no commands. */
export async function loadCommandRegistry(file) {
  let raw;
  try {
    raw = parseYaml(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        commands: [],
        inheritedEnvironmentKeys: ['PATH'],
        changeBudget: { ...DEFAULT_CHANGE_BUDGET },
      };
    }
    throw new Error(`command registry is unreadable: ${file}`);
  }
  if (!raw || typeof raw !== 'object' || raw.schema_version !== 1) {
    throw new Error('command registry must be an object with schema_version: 1');
  }
  const commands = Object.entries(raw.commands ?? {}).map(([id, value]) => {
    if (!COMMAND_ID.test(id)) throw new Error(`command id "${id}" is invalid`);
    if (!value || typeof value.executable !== 'string' || !EXECUTABLE.test(value.executable)) {
      throw new Error(
        `command ${id}: executable must be a bare executable name (no path, no shell)`,
      );
    }
    const args = value.args ?? [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error(`command ${id}: args must be an array of strings`);
    }
    return { id, executable: value.executable, args };
  });
  const inheritedEnvironmentKeys = raw.inherited_env ?? ['PATH'];
  if (
    !Array.isArray(inheritedEnvironmentKeys) ||
    inheritedEnvironmentKeys.some((key) => !ENV_KEY.test(key))
  ) {
    throw new Error('inherited_env must be an array of environment variable names');
  }
  const changeBudget = { ...DEFAULT_CHANGE_BUDGET, ...(raw.change_budget ?? {}) };
  for (const key of ['allowedPathPrefixes', 'forbiddenPathPrefixes']) {
    if (
      !Array.isArray(changeBudget[key]) ||
      changeBudget[key].some((entry) => typeof entry !== 'string')
    ) {
      throw new Error(`change_budget.${key} must be an array of strings`);
    }
  }
  let gitAuthor;
  if (raw.git_author !== undefined) {
    const { name, email } = raw.git_author ?? {};
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 128 ||
      /[\u0000-\u001f]/.test(name)
    ) {
      throw new Error('git_author.name must be a short single-line string');
    }
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 200) {
      throw new Error('git_author.email must look like an email address');
    }
    gitAuthor = { name: name.trim(), email };
  }
  return { commands, inheritedEnvironmentKeys, changeBudget, ...(gitAuthor ? { gitAuthor } : {}) };
}

async function git(cwd, args, maxBuffer = MAX_DIFF_BYTES) {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    maxBuffer,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

/**
 * Creates missing parent directories one segment at a time. A symlink or non-directory anywhere on
 * the way is refused, so a link inside the repository cannot redirect writes outside the worktree.
 */
async function ensureParentDirectories(workspacePath, relativePath) {
  let current = workspacePath;
  for (const segment of path.posix.dirname(relativePath).split('/')) {
    if (segment === '.' || segment === '') continue;
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(current);
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(
        `refusing to write through a link or file at ${path.relative(workspacePath, current)}`,
      );
    }
  }
}

const isGenerated = (file) =>
  /(^|\/)(dist|build|coverage)\//.test(file) || /\.min\.(js|css)$/.test(file);

/**
 * WorkspacePort backed by the control-plane git worktree backend. Every effect is authorized by the
 * sandbox policy and executed through registered, shell-less commands; the main checkout is never
 * modified (changes live in a detached worktree under .freehighlander/runtime/workspaces).
 */
export async function createLocalWorkspacePort({ root, repoPath, registry, env = process.env }) {
  const sandboxPolicy = parseSandboxPolicyYaml(
    await readFile(path.join(root, '.freehighlander', 'sandbox-policy.yaml'), 'utf8'),
  );
  const backend = new LocalGitWorktreeBackend({
    runtimeRoot: path.join(root, '.freehighlander', 'runtime', 'workspaces'),
  });
  let handle;
  let sequence = 0;
  let lastCommandOutput = '';

  const authorizer = {
    authorize: (request) => {
      const decision = evaluateSandboxPermission(sandboxPolicy, {
        capability: request.kind === 'COMMAND' ? 'COMMAND_EXECUTE' : 'FILESYSTEM_WRITE',
        repositoryRoot: handle.workspacePath,
        roleAllows: true,
        workflowAllows: true,
        cwd: handle.workspacePath,
        targetPath: handle.workspacePath,
        timeoutMs: request.timeoutMs,
        envAllowlist: registry.inheritedEnvironmentKeys,
      });
      return { ...decision, authority: 'NONE' };
    },
  };

  const requireHandle = () => {
    if (!handle) throw new Error('workspace has not been created');
    return handle;
  };

  return {
    async ensure(runId, previous) {
      if (previous?.descriptor) {
        handle = await backend.reattach(previous.descriptor);
      } else {
        const repositoryRoot = await realpath(path.resolve(root, repoPath));
        const exactRevision = (
          await git(repositoryRoot, ['rev-parse', '--verify', 'HEAD^{commit}'])
        ).trim();
        const descriptor = createExecutionWorkspaceDescriptor({
          workspaceId: `ws-${runId}`,
          runId,
          repositoryIdentity: repositoryRoot,
          exactRevision,
          runSnapshotHash: sha256(`${runId}:${exactRevision}`),
          backendId: 'local-git-worktree',
          accessMode: 'MUTABLE_IMPLEMENTATION',
        });
        handle = await backend.create(descriptor, repositoryRoot);
      }
      return {
        descriptor: handle.descriptor,
        repositoryRoot: handle.repositoryRoot,
        workspacePath: handle.workspacePath,
      };
    },

    async applyChanges(files) {
      const current = requireHandle();
      const budget = registry.changeBudget;
      for (const file of files) {
        const forbidden = budget.forbiddenPathPrefixes.some(
          (prefix) => file.path === prefix.replace(/\/$/, '') || file.path.startsWith(prefix),
        );
        const outside =
          budget.allowedPathPrefixes.length > 0 &&
          !budget.allowedPathPrefixes.some((prefix) => file.path.startsWith(prefix));
        if (forbidden || outside)
          throw new Error(`path ${file.path} is outside the allowed change scope`);
        const decision = evaluateSandboxPermission(sandboxPolicy, {
          capability: 'FILESYSTEM_WRITE',
          repositoryRoot: current.workspacePath,
          roleAllows: true,
          workflowAllows: true,
          targetPath: path.join(current.workspacePath, file.path),
        });
        if (!decision.allowed)
          throw new Error(`sandbox denied write to ${file.path}: ${decision.reason}`);
      }
      const receipts = [];
      for (const file of files) {
        await ensureParentDirectories(current.workspacePath, file.path);
        await backend.writeText(current, file.path, file.content, MAX_CHANGE_FILE_BYTES);
        receipts.push({
          path: file.path,
          bytes: Buffer.byteLength(file.content, 'utf8'),
          sha256: sha256(file.content),
        });
      }
      return receipts;
    },

    async runCommand(commandId, timeoutMs) {
      const current = requireHandle();
      if (!registry.commands.some((command) => command.id === commandId)) {
        throw new Error(`command ${commandId} is not registered`);
      }
      const base = createLocalCommandActivityExecutor(current, {
        commands: registry.commands,
        inheritedEnvironmentKeys: registry.inheritedEnvironmentKeys,
      });
      const runner = new ActivityRunner(authorizer, {
        COMMAND: {
          id: base.id,
          async execute(request) {
            const outcome = await base.execute(request);
            lastCommandOutput = outcome.output;
            return outcome;
          },
        },
      });
      sequence += 1;
      lastCommandOutput = '';
      const started = Date.now();
      const result = await runner.run({
        schemaVersion: 1,
        activityId: `${current.descriptor.runId}-cmd-${sequence}`,
        runId: current.descriptor.runId,
        workspaceHash: current.descriptor.workspaceHash,
        kind: 'COMMAND',
        input: JSON.stringify({ schemaVersion: 1, commandId }),
        timeoutMs,
        attempt: 1,
        executionMode: 'LIVE',
      });
      if (result.status === 'DENIED') throw new Error(`command denied: ${result.reason}`);

      let tail = '';
      try {
        const parsed = JSON.parse(lastCommandOutput);
        tail = `${parsed.stdout ?? ''}${parsed.stderr ?? ''}`;
      } catch {
        tail = '';
      }
      return {
        commandId,
        // The executor reports success/failure, not the exact code: any failure is reported as 1.
        exitCode: result.status === 'SUCCEEDED' ? 0 : 1,
        timedOut: result.failureKind === 'COMMAND_TIMEOUT',
        durationMs: Date.now() - started,
        outputTail: String(redactSensitive(tail.slice(-OUTPUT_TAIL_CHARS))),
      };
    },

    /**
     * Commits the workspace change on a new local branch. Requires the operator's GIT_WRITE capability to
     * be ACTIVE in the durable authority state (default DENY; enabled through the authority UI with exact
     * human approval) and the worktree HEAD to be unchanged. Never pushes.
     */
    async commit({ message, branchPrefix }) {
      const current = requireHandle();
      if (!registry.gitAuthor) {
        throw new Error('git_author is not configured in the command registry');
      }
      const stateFile =
        env.FREEHIGHLANDER_AUTHORITY_STATE ??
        path.join(root, '.freehighlander', 'runtime', 'authority-capabilities.json');
      const gate = new AuthorityCapabilityExecutionGate({
        stateStore: new AuthorityCapabilityStateStore(stateFile),
        expectedRevision: current.descriptor.exactRevision,
        observeRevision: () =>
          execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
            cwd: current.workspacePath,
            encoding: 'utf8',
          }).trim(),
      });
      const decision = gate.check('GIT_WRITE');
      if (!decision.allowed) {
        throw new Error(
          `GIT_WRITE is not permitted (${decision.reasons.join(', ')}); enable it in the operator authority UI (npm run authority:start)`,
        );
      }

      await git(current.workspacePath, ['add', '-A', '-N']);
      const paths = (await git(current.workspacePath, ['diff', '--name-only', 'HEAD']))
        .split('\n')
        .filter(Boolean);
      if (paths.length === 0) throw new Error('nothing to commit');
      const branch = `${branchPrefix}/${current.descriptor.runId.slice(0, 8)}`;

      const base = createGatedLocalGitWriteExecutor(gate, current, {
        authorName: registry.gitAuthor.name,
        authorEmail: registry.gitAuthor.email,
      });
      let captured = '';
      const runner = new ActivityRunner(authorizer, {
        GIT: {
          id: base.id,
          async execute(request) {
            const outcome = await base.execute(request);
            captured = outcome.output;
            return outcome;
          },
        },
      });
      sequence += 1;
      const result = await runner.run({
        schemaVersion: 1,
        activityId: `${current.descriptor.runId}-git-${sequence}`,
        runId: current.descriptor.runId,
        workspaceHash: current.descriptor.workspaceHash,
        kind: 'GIT',
        input: JSON.stringify({
          schemaVersion: 1,
          operation: 'COMMIT_CHANGESET',
          branch,
          message,
          paths,
        }),
        timeoutMs: 120_000,
        attempt: 1,
        executionMode: 'LIVE',
      });
      if (result.status !== 'SUCCEEDED') {
        throw new Error(`commit failed: ${result.failureKind ?? result.reason}`);
      }
      const committed = JSON.parse(captured);
      return {
        branch: committed.branch,
        headRevision: committed.headRevision,
        paths: committed.paths,
      };
    },

    /** Restores tracked files and removes untracked (non-ignored) ones; ignored dirs such as node_modules stay. */
    async reset() {
      const { workspacePath } = requireHandle();
      await git(workspacePath, ['reset', '--hard', 'HEAD']);
      await git(workspacePath, ['clean', '-fd']);
    },

    async diff() {
      const current = requireHandle();
      const cwd = current.workspacePath;
      await git(cwd, ['add', '-A', '-N']);
      const numstat = (await git(cwd, ['diff', '--numstat', 'HEAD'])).trim();
      const manifest = numstat
        ? numstat.split('\n').map((line) => {
            const [added, deleted, ...rest] = line.split('\t');
            return {
              path: rest.join('\t'),
              additions: added === '-' ? 0 : Number(added),
              deletions: deleted === '-' ? 0 : Number(deleted),
              binary: added === '-',
              generated: isGenerated(rest.join('\t')),
            };
          })
        : [];
      const diff = await git(cwd, ['diff', 'HEAD']);
      const decision = evaluateChangeBudget(manifest, registry.changeBudget);
      return {
        diff,
        diffHash: sha256(diff),
        manifest: manifest.map(({ path: file, additions, deletions }) => ({
          path: file,
          additions,
          deletions,
        })),
        budgetViolations: [...decision.reasonCodes],
      };
    },
  };
}

export function formatWorkspaceHint(state) {
  const workspace = state?.workspace;
  if (!workspace?.workspacePath) return undefined;
  return `workspace: ${workspace.workspacePath}  (review: git -C "${workspace.workspacePath}" diff HEAD)`;
}
