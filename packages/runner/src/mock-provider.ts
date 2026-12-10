import type {
  ProviderAdapter,
  ProviderCapability,
  ProviderHealth,
  ProviderRequest,
  ProviderResponse,
} from '@freehighlander/model-runtime';

/** Deterministic offline provider for demos, tests and dry runs. Never touches the network. */
export class MockProviderAdapter implements ProviderAdapter {
  constructor(
    readonly id: string = 'mock',
    private readonly failWith?: string,
  ) {}

  capabilities(): ReadonlySet<ProviderCapability> {
    return new Set<ProviderCapability>();
  }

  async health(): Promise<ProviderHealth> {
    return { available: true, detail: 'mock provider' };
  }

  async invoke(request: ProviderRequest): Promise<ProviderResponse> {
    if (this.failWith) {
      throw Object.assign(new Error('simulated provider failure'), { kind: this.failWith });
    }
    const inputTokens = Math.ceil(request.input.length / 4);
    const output = `[mock:${request.logicalRole}] ${request.input.split('\n').at(-1)?.slice(0, 160) ?? ''}`;
    const outputTokens = Math.ceil(output.length / 4);
    return {
      output,
      model: request.model,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      latencyMs: 0,
    };
  }
}
