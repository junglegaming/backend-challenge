import { ConcurrencyConflictError } from '../errors';
import type { Metrics } from '../ports/metrics';

export interface RetryOptions {
  readonly operation: string;
  readonly maxAttempts: number;
  readonly metrics: Metrics;
  /** Base delay in ms; each attempt waits base * attempt plus jitter. */
  readonly baseDelayMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries a unit of work that lost a race (ConcurrencyConflictError). Bounded
 * and jittered; other errors propagate immediately. The retry re-reads
 * everything, so it observes the winner's committed state (usually turning the
 * request into an idempotent replay).
 */
export async function retryOnConcurrencyConflict<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  const baseDelayMs = options.baseDelayMs ?? 5;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError) || attempt >= options.maxAttempts) {
        throw error;
      }
      options.metrics.retry(options.operation, error.reason);
      await sleep(baseDelayMs * attempt + Math.random() * baseDelayMs);
    }
  }
}
