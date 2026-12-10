import { parseSchemaLite, sampleFromSchema, type VerdictValue } from './output-schema.js';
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
    private readonly mockVerdict: VerdictValue = 'PASS',
    private readonly mockJson?: unknown,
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
    const output =
      this.structuredReply(request.input) ??
      `[mock:${request.logicalRole}] ${request.input.split('\n').at(-1)?.slice(0, 160) ?? ''}`;
    const outputTokens = Math.ceil(output.length / 4);
    return {
      output,
      model: request.model,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      latencyMs: 0,
    };
  }

  /** Offline stand-in for a model that obeys the output contract embedded in the prompt. */
  private structuredReply(input: string): string | undefined {
    const contract = /FH_OUTPUT_CONTRACT:(verdict|json|changes)/.exec(input);
    const line = /^FH_OUTPUT_SCHEMA:(.*)$/m.exec(input);
    if (!contract || !line) return undefined;
    if (contract[1] === 'verdict') {
      return JSON.stringify({ verdict: this.mockVerdict, reasons: [`mock ${this.mockVerdict}`] });
    }
    if (this.mockJson !== undefined) return JSON.stringify(this.mockJson);
    return JSON.stringify(sampleFromSchema(parseSchemaLite(JSON.parse(line[1] as string))));
  }
}
