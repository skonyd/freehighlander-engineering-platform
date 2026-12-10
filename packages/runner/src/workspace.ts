/**
 * Side-effect port for COMMAND nodes. The runner never touches the filesystem, git or a shell
 * itself: every effect goes through this port, whose implementation lives with the operator
 * (control-plane worktree backend, sandbox policy, registered commands, change budget).
 *
 * Model output only ever reaches the port as validated data (`ChangeFile[]`); a model can name a
 * registered command id through a workflow it cannot edit, but can never define an executable.
 */
import { CHANGES_SCHEMA, MAX_CHANGE_FILE_BYTES, parseStructuredReply } from './output-schema.js';

export interface ChangeFile {
  readonly path: string;
  readonly content: string;
}

export interface WriteReceipt {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface CommandResult {
  readonly commandId: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** Bounded, redacted tail of stdout+stderr. */
  readonly outputTail: string;
}

export interface WorkspaceDiff {
  readonly diff: string;
  readonly diffHash: string;
  readonly manifest: readonly { path: string; additions: number; deletions: number }[];
  /** Non-empty when the change budget (scope / size limits) is violated. */
  readonly budgetViolations: readonly string[];
}

export interface CommitResult {
  readonly branch: string;
  readonly headRevision: string;
  readonly paths: readonly string[];
}

export interface WorkspacePort {
  /** Creates (or re-attaches) the isolated workspace; returns an opaque, JSON-serializable reference. */
  ensure(runId: string, previous?: unknown): Promise<unknown>;
  /** Writes validated files. Must reject paths outside the workspace and budget violations. */
  applyChanges(files: readonly ChangeFile[]): Promise<readonly WriteReceipt[]>;
  /** Runs an operator-registered command (no shell, fixed args, allowlisted environment). */
  runCommand(commandId: string, timeoutMs: number): Promise<CommandResult>;
  diff(): Promise<WorkspaceDiff>;
  /** Restores tracked files and removes untracked (non-ignored) ones so retries start from a clean tree. */
  reset?(): Promise<void>;
  /**
   * Commits the workspace change on a new local branch. Must be gated by the operator's GIT_WRITE
   * capability; never pushes. Optional: ports without a gate simply do not offer it.
   */
  commit?(input: { message: string; branchPrefix: string }): Promise<CommitResult>;
}

export type CommandAction =
  | { readonly action: 'apply-changes'; readonly from: string }
  | { readonly action: 'run'; readonly id: string; readonly timeoutMs: number }
  | { readonly action: 'diff' }
  | { readonly action: 'commit'; readonly message: string; readonly branchPrefix: string };

export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;

const SAFE_SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9._@ +-]*$/;

/** Repository-relative POSIX path with no traversal, absolute roots, dot-git or control characters. */
export function validateChangePath(candidate: string): string | undefined {
  if (candidate.length === 0 || candidate.length > 300) return 'path length is invalid';
  if (/[\u0000-\u001f\\]/.test(candidate)) return 'path contains control characters or backslashes';
  if (candidate.startsWith('/') || /^[A-Za-z]:/.test(candidate)) return 'path must be relative';
  const segments = candidate.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..')
      return 'path contains empty or traversal segments';
    if (segment.toLowerCase() === '.git') return 'path touches .git';
    if (!SAFE_SEGMENT.test(segment)) return 'path contains unsupported characters';
  }
  return undefined;
}

export type ParsedChanges =
  | { readonly ok: true; readonly summary: string; readonly files: readonly ChangeFile[] }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Strictly parses and validates a model-proposed change set (also usable on stored node output). */
export function parseChanges(text: string): ParsedChanges {
  const parsed = parseStructuredReply(text, CHANGES_SCHEMA);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const value = parsed.value as { summary: string; files: ChangeFile[] };
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const file of value.files) {
    const problem = validateChangePath(file.path);
    if (problem) errors.push(`${file.path.slice(0, 80)}: ${problem}`);
    const key = file.path.toLowerCase();
    if (seen.has(key)) errors.push(`${file.path.slice(0, 80)}: duplicate path`);
    seen.add(key);
    if (Buffer.byteLength(file.content) > MAX_CHANGE_FILE_BYTES) {
      errors.push(`${file.path.slice(0, 80)}: file is too large`);
    }
  }
  return errors.length > 0
    ? { ok: false, errors: errors.slice(0, 10) }
    : { ok: true, summary: value.summary, files: value.files };
}
