import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { measureMonotonicDuration } from './monotonic-timing.js';
import type {
  ProviderAdapter,
  ProviderCapability,
  ProviderFailureKind,
  ProviderHealth,
  ProviderRequest,
  ProviderResponse,
  ProviderUsage,
} from './index.js';

export type CliOutputFormat = 'text' | 'claude-json' | 'codex-jsonl' | 'agy-stream-json';

export interface CliProviderOptions {
  /** Bare executable name resolved through PATH (no path separators, no shell). */
  readonly executable: string;
  /** Fixed arguments placed before the model flag. */
  readonly args?: readonly string[];
  /**
   * Complete replacement for `args` when the call carries a read-only workspace: the tool then runs with
   * that directory as cwd and whatever read-only tool profile the operator registered. Absent = the
   * provider cannot be given a workspace.
   */
  readonly worktreeReadArgs?: readonly string[];
  /** Like `worktreeReadArgs`, for a scratch copy the tool may edit (file tools only, no shell, no network). */
  readonly worktreeWriteArgs?: readonly string[];
  /** Flag that carries the model id (e.g. --model); omitted when the tool has no such flag. */
  readonly modelFlag?: string;
  /** Flag that receives a file path the tool writes its final answer to (e.g. codex -o). */
  readonly outputFileFlag?: string;
  /** Arguments appended after everything else (e.g. `-` for stdin). */
  readonly trailingArgs?: readonly string[];
  /** Environment: only these keys are copied from `env` (login state lives in HOME). */
  readonly envAllowlist?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxOutputBytes?: number;
  /**
   * How to read the tool's stdout: `text` (default) is the answer itself; `claude-json` is
   * `claude -p --output-format json` (answer + real token usage); `codex-jsonl` is `codex exec --json`
   * (real token usage on stdout; the answer still comes from the output file).
   */
  readonly format?: CliOutputFormat;
}

export class CliProviderInvocationError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderFailureKind,
  ) {
    super(message);
    this.name = 'CliProviderInvocationError';
  }
}

const EXECUTABLE = /^[A-Za-z0-9._-]+$/;

/**
 * Runs an installed, subscription-authenticated CLI (Codex, Claude Code, …) as a model provider.
 * The prompt goes over stdin, never argv; the tool runs in an empty scratch directory with a minimal
 * environment, so a provider call can neither see the repository nor receive harness secrets.
 */
export class CliProviderAdapter implements ProviderAdapter {
  readonly #options: CliProviderOptions;

  constructor(
    readonly id: string,
    options: CliProviderOptions,
  ) {
    if (!id.trim()) throw new Error('provider id is required');
    if (!EXECUTABLE.test(options.executable)) {
      throw new Error('cli executable must be a bare name (no path, no shell)');
    }
    this.#options = options;
  }

  capabilities(): ReadonlySet<ProviderCapability> {
    return new Set<ProviderCapability>();
  }

  async health(): Promise<ProviderHealth> {
    const found = await this.#run(['--version'], '', 5_000, 64 * 1024).then(
      (result) => result.code === 0,
      () => false,
    );
    return found
      ? { available: true }
      : { available: false, detail: `${this.#options.executable} is not runnable` };
  }

  async invoke(request: ProviderRequest): Promise<ProviderResponse> {
    if (!request.input)
      throw new CliProviderInvocationError('input is required', 'malformed_output');
    if (!request.model)
      throw new CliProviderInvocationError('model is required', 'malformed_output');
    if (request.readOnlyWorkspace && !this.#options.worktreeReadArgs) {
      throw new CliProviderInvocationError(
        `${this.#options.executable} has no worktree_read_args in the cli registry; it cannot receive a read-only workspace`,
        'provider_unavailable',
      );
    }
    if (request.writableWorkspace && !this.#options.worktreeWriteArgs) {
      throw new CliProviderInvocationError(
        `${this.#options.executable} has no worktree_write_args in the cli registry; it cannot receive a writable workspace`,
        'provider_unavailable',
      );
    }
    if (request.writableWorkspace && request.readOnlyWorkspace) {
      throw new CliProviderInvocationError(
        'a call gets one workspace, not two',
        'malformed_output',
      );
    }
    const startedAt = performance.now();
    const scratch = await mkdtemp(path.join(tmpdir(), 'fh-cli-'));
    try {
      const args = [
        ...(request.writableWorkspace
          ? (this.#options.worktreeWriteArgs ?? [])
          : request.readOnlyWorkspace
            ? (this.#options.worktreeReadArgs ?? [])
            : (this.#options.args ?? [])),
      ];
      if (this.#options.modelFlag && request.model !== 'default') {
        args.push(this.#options.modelFlag, request.model);
      }
      const outFile = path.join(scratch, 'answer.txt');
      if (this.#options.outputFileFlag) args.push(this.#options.outputFileFlag, outFile);
      args.push(...(this.#options.trailingArgs ?? []));
      const result = await this.#run(
        args,
        this.#options.format === 'agy-stream-json'
          ? `${JSON.stringify({ event: 'user', message: { content: request.input } })}\n`
          : request.input,
        request.timeoutMs,
        this.#options.maxOutputBytes ?? 4 * 1024 * 1024,
        // The answer file always lives in the scratch dir; only the tool's cwd moves into the export.
        request.writableWorkspace ?? request.readOnlyWorkspace ?? scratch,
      );
      if (result.code !== 0) {
        throw new CliProviderInvocationError(
          `${this.#options.executable} exited ${result.code}: ${result.stderr.trim().slice(0, 500) || result.stdout.trim().slice(0, 500)}`,
          classify(`${result.stderr}\n${result.stdout}`),
        );
      }
      const parsed = parseStdout(this.#options.format ?? 'text', result.stdout);
      const output = (
        this.#options.outputFileFlag ? await readFile(outFile, 'utf8').catch(() => '') : parsed.text
      ).trim();
      if (!output)
        throw new CliProviderInvocationError('cli produced no output', 'malformed_output');
      return {
        output,
        model: request.model,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        latencyMs: measureMonotonicDuration(startedAt, performance.now()).durationMs,
      };
    } finally {
      // Best effort: a killed tool may still hold its cwd for a moment (Windows EBUSY) and cleanup must
      // never replace the real failure.
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
        () => undefined,
      );
    }
  }

  async #run(
    args: readonly string[],
    stdin: string,
    timeoutMs: number,
    maxBytes: number,
    cwd: string = tmpdir(),
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const source = this.#options.env ?? {};
    const env: Record<string, string> = {};
    for (const key of this.#options.envAllowlist ?? ['PATH', 'HOME']) {
      const value = source[key];
      if (value !== undefined) env[key] = value;
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.#options.executable, args, { cwd, env, stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        action();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() =>
          reject(new CliProviderInvocationError('cli call timed out', 'transport_failure')),
        );
      }, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > maxBytes) {
          child.kill('SIGKILL');
          finish(() =>
            reject(new CliProviderInvocationError('cli output too large', 'malformed_output')),
          );
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-8000);
      });
      child.on('error', (error) =>
        finish(() =>
          reject(
            new CliProviderInvocationError(
              `cannot start ${this.#options.executable}: ${error.message}`,
              'provider_unavailable',
            ),
          ),
        ),
      );
      child.on('close', (code) => finish(() => resolve({ code: code ?? 1, stdout, stderr })));
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    });
  }
}

function classify(text: string): ProviderFailureKind {
  if (
    /oauth|log ?in|sign ?in|unauthori[sz]ed|not authenticated|authentication required|session expired|401|403/i.test(
      text,
    )
  )
    return 'auth_unavailable';
  if (/quota|usage limit|credits?|exhaust/i.test(text)) return 'quota_exhausted';
  if (/rate.?limit|429|too many requests/i.test(text)) return 'rate_limited';
  return 'provider_unavailable';
}

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function buildUsage(input: number, cached: number | undefined, output: number): ProviderUsage {
  return {
    inputTokens: input,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    outputTokens: output,
    totalTokens: input + output,
  };
}

function parseStdout(
  format: CliOutputFormat,
  stdout: string,
): { text: string; usage?: ProviderUsage } {
  if (format === 'text') return { text: stdout };
  try {
    if (format === 'agy-stream-json') {
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        const event = JSON.parse(line) as { event?: string; result?: Record<string, unknown> };
        if (event.event !== 'result' || !event.result) continue;
        const r = event.result;
        if (r.status !== 'SUCCESS') {
          throw new CliProviderInvocationError(
            `agy reported ${String(r.status)}: ${String(r.error ?? r.response ?? '').slice(0, 300)}`,
            classify(JSON.stringify(r)),
          );
        }
        const u = (r.usage ?? {}) as Record<string, unknown>;
        const input = (count(u.input_tokens) ?? 0) + (count(u.cache_read_tokens) ?? 0);
        const output = (count(u.output_tokens) ?? 0) + (count(u.thinking_tokens) ?? 0);
        return {
          text: typeof r.response === 'string' ? r.response : '',
          usage: buildUsage(input, count(u.cache_read_tokens), output),
        };
      }
      return { text: '' };
    }
    if (format === 'claude-json') {
      const doc = JSON.parse(stdout) as { result?: unknown; usage?: Record<string, unknown> };
      const text = typeof doc.result === 'string' ? doc.result : '';
      const u = doc.usage ?? {};
      const cachedRead = count(u.cache_read_input_tokens) ?? 0;
      const input =
        (count(u.input_tokens) ?? 0) + (count(u.cache_creation_input_tokens) ?? 0) + cachedRead;
      return { text, usage: buildUsage(input, cachedRead, count(u.output_tokens) ?? 0) };
    }
    let usage: ProviderUsage | undefined;
    for (const line of stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const event = JSON.parse(line) as { type?: string; usage?: Record<string, unknown> };
      if (event.type === 'turn.completed' && event.usage) {
        usage = buildUsage(
          count(event.usage.input_tokens) ?? 0,
          count(event.usage.cached_input_tokens),
          (count(event.usage.output_tokens) ?? 0) +
            (count(event.usage.reasoning_output_tokens) ?? 0),
        );
      }
    }
    return { text: '', ...(usage ? { usage } : {}) };
  } catch (error) {
    if (error instanceof CliProviderInvocationError) throw error;
    throw new CliProviderInvocationError('cli stdout is not the expected JSON', 'malformed_output');
  }
}
