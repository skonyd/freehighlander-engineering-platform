import { measureMonotonicDuration } from './monotonic-timing.js';
import { parseProviderRetryAfterMs } from './retry-after.js';
import type {
  ProviderAdapter,
  ProviderCapability,
  ProviderFailureKind,
  ProviderHealth,
  ProviderModelDiscovery,
  ProviderRequest,
  ProviderResponse,
  ProviderUsage,
} from './index.js';

export interface AnthropicProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly anthropicVersion?: string;
  /** The Messages API requires an output cap; this bounds every call. */
  readonly maxOutputTokens?: number;
  readonly healthTimeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly monotonicNow?: () => number;
}

export class AnthropicProviderInvocationError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderFailureKind,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AnthropicProviderInvocationError';
  }
}

interface MessagesResponse {
  readonly model?: unknown;
  readonly content?: unknown;
  readonly usage?: {
    readonly input_tokens?: unknown;
    readonly output_tokens?: unknown;
    readonly cache_read_input_tokens?: unknown;
  };
}

interface ModelsResponse {
  readonly data?: unknown;
}

/** Native Anthropic Messages API adapter (text in, text out). */
export class AnthropicProviderAdapter implements ProviderAdapter {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #version: string;
  readonly #maxOutputTokens: number;
  readonly #healthTimeoutMs: number;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #monotonicNow: () => number;

  constructor(
    readonly id: string,
    options: AnthropicProviderOptions,
  ) {
    if (!id.trim()) throw new Error('provider id is required');
    if (!options.apiKey.trim()) throw new Error('Anthropic apiKey is required');
    const maxOutputTokens = options.maxOutputTokens ?? 8192;
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 128_000) {
      throw new Error('maxOutputTokens must be an integer between 1 and 128000');
    }
    this.#apiKey = options.apiKey;
    this.#baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    this.#version = options.anthropicVersion ?? '2023-06-01';
    this.#maxOutputTokens = maxOutputTokens;
    this.#healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
    this.#headers = options.headers ?? {};
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  capabilities(): ReadonlySet<ProviderCapability> {
    return new Set<ProviderCapability>(['usage_token_breakdown']);
  }

  async health(): Promise<ProviderHealth> {
    try {
      const response = await this.#fetchWithTimeout(
        `${this.#baseUrl}/v1/models?limit=1`,
        { method: 'GET', headers: this.#requestHeaders() },
        this.#healthTimeoutMs,
      );
      return response.ok
        ? { available: true }
        : { available: false, detail: `HTTP ${response.status}` };
    } catch (error) {
      return {
        available: false,
        detail: error instanceof Error ? error.message : 'unknown provider error',
      };
    }
  }

  async listModels(): Promise<readonly ProviderModelDiscovery[]> {
    const raw = await this.#getJson(`${this.#baseUrl}/v1/models?limit=1000`);
    const data = (raw as ModelsResponse).data;
    if (!Array.isArray(data)) {
      throw new AnthropicProviderInvocationError(
        'model discovery has no data array',
        'malformed_output',
      );
    }
    const seen = new Set<string>();
    const models: ProviderModelDiscovery[] = [];
    for (const entry of data as { id?: unknown; display_name?: unknown }[]) {
      const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
      if (!id) {
        throw new AnthropicProviderInvocationError(
          'model discovery returned an invalid id',
          'malformed_output',
        );
      }
      if (seen.has(id)) continue;
      seen.add(id);
      models.push({
        modelId: id,
        ...(typeof entry.display_name === 'string' ? { displayName: entry.display_name } : {}),
        locality: 'REMOTE',
      });
    }
    return models.sort((left, right) => left.modelId.localeCompare(right.modelId));
  }

  async invoke(request: ProviderRequest): Promise<ProviderResponse> {
    if (!request.input)
      throw new AnthropicProviderInvocationError('input is required', 'malformed_output');
    if (!request.model)
      throw new AnthropicProviderInvocationError('model is required', 'malformed_output');
    if (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 1) {
      throw new AnthropicProviderInvocationError('timeoutMs must be positive', 'malformed_output');
    }
    if (
      request.effort !== undefined &&
      !['default', 'none'].includes(request.effort.toLowerCase())
    ) {
      throw new AnthropicProviderInvocationError(
        'the Anthropic adapter does not map reasoning effort',
        'malformed_output',
      );
    }

    const startedAt = this.#monotonicNow();
    let response: Response;
    try {
      response = await this.#fetchWithTimeout(
        `${this.#baseUrl}/v1/messages`,
        {
          method: 'POST',
          headers: this.#requestHeaders(),
          body: JSON.stringify({
            model: request.model,
            max_tokens: this.#maxOutputTokens,
            messages: [{ role: 'user', content: request.input }],
          }),
        },
        request.timeoutMs,
      );
    } catch (error) {
      throw new AnthropicProviderInvocationError(
        isAbortError(error)
          ? 'provider request timed out'
          : error instanceof Error
            ? error.message
            : 'provider transport failed',
        'transport_failure',
      );
    }

    const raw = await response.text();
    if (!response.ok) {
      throw new AnthropicProviderInvocationError(
        `provider returned HTTP ${response.status}: ${truncate(raw, 500)}`,
        classifyHttpFailure(response.status, raw),
        response.status,
        parseProviderRetryAfterMs(response.headers.get('retry-after')),
      );
    }

    let parsed: MessagesResponse;
    try {
      parsed = JSON.parse(raw) as MessagesResponse;
    } catch {
      throw new AnthropicProviderInvocationError(
        'provider returned invalid JSON',
        'malformed_output',
      );
    }

    const blocks = Array.isArray(parsed.content)
      ? (parsed.content as { type?: unknown; text?: unknown }[])
      : [];
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('');
    if (!text) {
      throw new AnthropicProviderInvocationError(
        'provider response has no text content',
        'malformed_output',
      );
    }

    const usage = mapUsage(parsed.usage);
    return {
      output: text,
      model: typeof parsed.model === 'string' ? parsed.model : request.model,
      ...(usage ? { usage } : {}),
      latencyMs: measureMonotonicDuration(startedAt, this.#monotonicNow()).durationMs,
    };
  }

  async #getJson(url: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetchWithTimeout(
        url,
        { method: 'GET', headers: this.#requestHeaders() },
        this.#healthTimeoutMs,
      );
    } catch (error) {
      throw new AnthropicProviderInvocationError(
        error instanceof Error ? error.message : 'provider transport failed',
        'transport_failure',
      );
    }
    const raw = await response.text();
    if (!response.ok) {
      throw new AnthropicProviderInvocationError(
        `provider returned HTTP ${response.status}: ${truncate(raw, 500)}`,
        classifyHttpFailure(response.status, raw),
        response.status,
      );
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new AnthropicProviderInvocationError(
        'provider returned invalid JSON',
        'malformed_output',
      );
    }
  }

  #requestHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...this.#headers,
      'x-api-key': this.#apiKey,
      'anthropic-version': this.#version,
    };
  }

  async #fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}

function mapUsage(usage: MessagesResponse['usage']): ProviderUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = numberValue(usage.input_tokens);
  const outputTokens = numberValue(usage.output_tokens);
  const cachedInputTokens = numberValue(usage.cache_read_input_tokens);
  const totalTokens =
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function classifyHttpFailure(status: number, body: string): ProviderFailureKind {
  if (status === 401 || status === 403) return 'auth_unavailable';
  if (status === 429)
    return /quota|credit|exhaust/i.test(body) ? 'quota_exhausted' : 'rate_limited';
  if (status === 400 && /credit balance|billing/i.test(body)) return 'quota_exhausted';
  if (status >= 500) return 'provider_unavailable'; // includes 529 overloaded
  if ([400, 404, 413, 422].includes(status)) return 'malformed_output'; // request rejected: not an availability problem
  return 'transport_failure';
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
