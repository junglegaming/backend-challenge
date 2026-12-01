import { InvariantViolationError } from './domain-error';

export interface ExponentialRetryOptions {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Attempts allowed before the work is considered exhausted. Omit for "retry forever". */
  readonly maxAttempts?: number;
}

/**
 * Capped exponential backoff: `min(maxDelay, base * 2^(attempt - 1))`.
 *
 * Deterministic on purpose: it is part of the domain contract (how long a
 * dependent transaction waits for its reference) and must be testable.
 * Callers that need jitter add it at the infrastructure edge.
 */
export class RetryPolicy {
  private constructor(
    readonly baseDelayMs: number,
    readonly maxDelayMs: number,
    readonly maxAttempts: number,
  ) {}

  static exponential(options: ExponentialRetryOptions): RetryPolicy {
    const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;
    if (options.baseDelayMs <= 0 || options.maxDelayMs < options.baseDelayMs || maxAttempts < 1) {
      throw new InvariantViolationError('Invalid retry policy configuration');
    }
    return new RetryPolicy(options.baseDelayMs, options.maxDelayMs, maxAttempts);
  }

  /** Delay to wait after the given (1-based) failed attempt. */
  delayFor(attempt: number): number {
    const exponent = Math.max(0, attempt - 1);
    // 2 ** 1024 is Infinity, which min() caps correctly; no overflow concerns.
    return Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** exponent);
  }

  nextAttemptAt(now: Date, attempt: number): Date {
    return new Date(now.getTime() + this.delayFor(attempt));
  }

  isExhausted(attempts: number): boolean {
    return attempts >= this.maxAttempts;
  }

  /** Sum of all delays until exhaustion; the longest a piece of work can wait. */
  totalWindowMs(): number {
    if (!Number.isFinite(this.maxAttempts)) {
      return Number.POSITIVE_INFINITY;
    }
    let total = 0;
    for (let attempt = 1; attempt < this.maxAttempts; attempt += 1) {
      total += this.delayFor(attempt);
    }
    return total;
  }
}
