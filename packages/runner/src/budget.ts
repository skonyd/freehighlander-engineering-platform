/**
 * Run budget: token / call / cost / wall-clock limits per run and per role.
 *
 * Rules (from .freehighlander/budget-policy.yaml): an exhausted budget is never a PASS, required
 * evidence is never truncated to fit, and authority is never lowered to save cost. Limits are checked
 * and reserved atomically before every model call (parallel branches share one ledger) and settled
 * with real usage afterwards. The provider API cannot cap output length, so a single call may
 * overshoot by its own output; the next call is then refused.
 */

export interface BudgetLimits {
  readonly maxTokens?: number;
  readonly maxModelCalls?: number;
  readonly maxCostUsd?: number;
  /** Run scope only. */
  readonly maxWallClockMs?: number;
}

export interface BudgetSpec {
  readonly run?: BudgetLimits;
  readonly roles: Readonly<Record<string, BudgetLimits>>;
  /** Fraction of a limit at which a one-time warning is emitted (0 < warnAt <= 1). */
  readonly warnAt: number;
}

export interface Pricing {
  readonly inputPerMTokUsd: number;
  readonly outputPerMTokUsd: number;
}

export const DEFAULT_WARN_AT = 0.8;

export interface BudgetViolation {
  readonly scope: string;
  readonly unit: 'tokens' | 'calls' | 'costUsd' | 'wallClockMs';
  readonly limit: number;
  readonly consumed: number;
}

export interface BudgetNotice extends BudgetViolation {
  readonly kind: 'warning' | 'exceeded';
}

export interface Bucket {
  tokens: number;
  costUsd: number;
  calls: number;
}

export interface BudgetLedgerSnapshot {
  readonly tokens: number;
  readonly costUsd: number;
  readonly calls: number;
  readonly elapsedMs: number;
  readonly byRole: Readonly<Record<string, Bucket>>;
  readonly warned: readonly string[];
}

export interface Reservation {
  readonly role: string;
  readonly tokens: number;
  readonly costUsd: number;
}

export class BudgetExceededError extends Error {
  readonly kind = 'budget_exhausted' as const;

  constructor(readonly violation: BudgetViolation) {
    super(
      `budget exhausted: ${violation.scope} ${violation.unit} ${round(violation.consumed)}/${violation.limit}`,
    );
    this.name = 'BudgetExceededError';
  }
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;
const empty = (): Bucket => ({ tokens: 0, costUsd: 0, calls: 0 });

export class BudgetLedger {
  readonly #spec: BudgetSpec;
  readonly #nowMs: () => number;
  readonly #startedAt: number;
  readonly #elapsedBefore: number;
  readonly #total: Bucket;
  readonly #byRole = new Map<string, Bucket>();
  readonly #reserved = {
    tokens: 0,
    costUsd: 0,
    byRole: new Map<string, { tokens: number; costUsd: number }>(),
  };
  readonly #warned: Set<string>;

  constructor(spec: BudgetSpec, nowMs: () => number, snapshot?: BudgetLedgerSnapshot) {
    this.#spec = spec;
    this.#nowMs = nowMs;
    this.#startedAt = nowMs();
    this.#elapsedBefore = snapshot?.elapsedMs ?? 0;
    this.#total = snapshot
      ? { tokens: snapshot.tokens, costUsd: snapshot.costUsd, calls: snapshot.calls }
      : empty();
    for (const [role, bucket] of Object.entries(snapshot?.byRole ?? {})) {
      this.#byRole.set(role, { ...bucket });
    }
    this.#warned = new Set(snapshot?.warned ?? []);
  }

  elapsedMs(): number {
    return this.#elapsedBefore + Math.max(0, this.#nowMs() - this.#startedAt);
  }

  remainingWallClockMs(): number | undefined {
    const limit = this.#spec.run?.maxWallClockMs;
    return limit === undefined ? undefined : limit - this.elapsedMs();
  }

  /** Atomic check-and-reserve. Counts the call immediately (a failed call may still cost money). */
  reserve(role: string, estimatedInputTokens: number, estimatedInputCostUsd: number): Reservation {
    const violation = this.#firstViolation(role, estimatedInputTokens, estimatedInputCostUsd);
    if (violation) throw new BudgetExceededError(violation);

    this.#total.calls += 1;
    this.#bucket(role).calls += 1;
    this.#reserved.tokens += estimatedInputTokens;
    this.#reserved.costUsd += estimatedInputCostUsd;
    const perRole = this.#reservedFor(role);
    perRole.tokens += estimatedInputTokens;
    perRole.costUsd += estimatedInputCostUsd;
    return { role, tokens: estimatedInputTokens, costUsd: estimatedInputCostUsd };
  }

  /** Replace the reservation with real usage; returns first-time warnings and exceeded limits. */
  settle(reservation: Reservation, actual: { tokens: number; costUsd: number }): BudgetNotice[] {
    this.#unreserve(reservation);
    this.#total.tokens += actual.tokens;
    this.#total.costUsd += actual.costUsd;
    const bucket = this.#bucket(reservation.role);
    bucket.tokens += actual.tokens;
    bucket.costUsd += actual.costUsd;
    return this.#notices(reservation.role);
  }

  /** The call failed before producing usage: drop the reservation (the call count stays). */
  release(reservation: Reservation): void {
    this.#unreserve(reservation);
  }

  snapshot(): BudgetLedgerSnapshot {
    return {
      tokens: this.#total.tokens,
      costUsd: round(this.#total.costUsd),
      calls: this.#total.calls,
      elapsedMs: this.elapsedMs(),
      byRole: Object.fromEntries(
        [...this.#byRole].map(([role, bucket]) => [
          role,
          { ...bucket, costUsd: round(bucket.costUsd) },
        ]),
      ),
      warned: [...this.#warned].sort(),
    };
  }

  #bucket(role: string): Bucket {
    let bucket = this.#byRole.get(role);
    if (!bucket) {
      bucket = empty();
      this.#byRole.set(role, bucket);
    }
    return bucket;
  }

  #reservedFor(role: string): { tokens: number; costUsd: number } {
    let reserved = this.#reserved.byRole.get(role);
    if (!reserved) {
      reserved = { tokens: 0, costUsd: 0 };
      this.#reserved.byRole.set(role, reserved);
    }
    return reserved;
  }

  #unreserve(reservation: Reservation): void {
    this.#reserved.tokens -= reservation.tokens;
    this.#reserved.costUsd -= reservation.costUsd;
    const perRole = this.#reservedFor(reservation.role);
    perRole.tokens -= reservation.tokens;
    perRole.costUsd -= reservation.costUsd;
  }

  #scopes(role: string): {
    name: string;
    limits: BudgetLimits;
    used: Bucket;
    reserved: { tokens: number; costUsd: number };
  }[] {
    const scopes = [];
    if (this.#spec.run) {
      scopes.push({
        name: 'run',
        limits: this.#spec.run,
        used: this.#total,
        reserved: { tokens: this.#reserved.tokens, costUsd: this.#reserved.costUsd },
      });
    }
    const roleLimits = this.#spec.roles[role];
    if (roleLimits) {
      scopes.push({
        name: `role:${role}`,
        limits: roleLimits,
        used: this.#bucket(role),
        reserved: { ...this.#reservedFor(role) },
      });
    }
    return scopes;
  }

  #firstViolation(role: string, tokens: number, costUsd: number): BudgetViolation | undefined {
    const wallClockLimit = this.#spec.run?.maxWallClockMs;
    if (wallClockLimit !== undefined && this.elapsedMs() >= wallClockLimit) {
      return {
        scope: 'run',
        unit: 'wallClockMs',
        limit: wallClockLimit,
        consumed: this.elapsedMs(),
      };
    }
    for (const scope of this.#scopes(role)) {
      const { limits, used, reserved } = scope;
      if (limits.maxModelCalls !== undefined && used.calls + 1 > limits.maxModelCalls) {
        return {
          scope: scope.name,
          unit: 'calls',
          limit: limits.maxModelCalls,
          consumed: used.calls,
        };
      }
      if (
        limits.maxTokens !== undefined &&
        used.tokens + reserved.tokens + tokens > limits.maxTokens
      ) {
        return {
          scope: scope.name,
          unit: 'tokens',
          limit: limits.maxTokens,
          consumed: used.tokens + reserved.tokens + tokens,
        };
      }
      if (
        limits.maxCostUsd !== undefined &&
        used.costUsd + reserved.costUsd + costUsd > limits.maxCostUsd
      ) {
        return {
          scope: scope.name,
          unit: 'costUsd',
          limit: limits.maxCostUsd,
          consumed: used.costUsd + reserved.costUsd + costUsd,
        };
      }
    }
    return undefined;
  }

  #notices(role: string): BudgetNotice[] {
    const notices: BudgetNotice[] = [];
    for (const scope of this.#scopes(role)) {
      const checks: [BudgetViolation['unit'], number | undefined, number][] = [
        ['tokens', scope.limits.maxTokens, scope.used.tokens],
        ['calls', scope.limits.maxModelCalls, scope.used.calls],
        ['costUsd', scope.limits.maxCostUsd, scope.used.costUsd],
      ];
      for (const [unit, limit, consumed] of checks) {
        if (limit === undefined) continue;
        const key = `${scope.name}:${unit}`;
        if (consumed > limit) {
          notices.push({ kind: 'exceeded', scope: scope.name, unit, limit, consumed });
        } else if (consumed >= limit * this.#spec.warnAt && !this.#warned.has(key)) {
          this.#warned.add(key);
          notices.push({ kind: 'warning', scope: scope.name, unit, limit, consumed });
        }
      }
    }
    return notices;
  }
}

/** Conservative estimate (code tokenizes worse than prose): ~3 characters per token. */
export function estimateInputTokens(input: string): number {
  return Math.ceil(input.length / 3);
}

export function costOf(
  pricing: Pricing | undefined,
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
  fallbackTokens: number,
): number {
  if (!pricing) return 0;
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  if (input !== undefined && output !== undefined) {
    return (input * pricing.inputPerMTokUsd + output * pricing.outputPerMTokUsd) / 1e6;
  }
  // Unknown split: price every token at the higher rate (never under-count).
  const tokens = usage?.totalTokens ?? fallbackTokens;
  return (tokens * Math.max(pricing.inputPerMTokUsd, pricing.outputPerMTokUsd)) / 1e6;
}

export function tokensOf(
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
  fallbackTokens: number,
): number {
  if (usage?.totalTokens !== undefined) return usage.totalTokens;
  if (usage?.inputTokens !== undefined || usage?.outputTokens !== undefined) {
    return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return fallbackTokens;
}
