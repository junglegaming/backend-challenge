import { InvariantViolationError } from '../shared/domain-error';
import { RetryPolicy } from '../shared/retry-policy';
import type { IntegrationEvent } from './integration-event';

export interface OutboxMessageState {
  readonly id: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
  readonly attempts: number;
  readonly nextAttemptAt?: Date | undefined;
  readonly publishedAt?: Date | undefined;
  readonly lastError?: string | undefined;
}

const MAX_ERROR_LENGTH = 500;

/**
 * An integration event waiting to be published. It is written in the same SQL
 * transaction as the change it describes and published by a relay after the
 * commit, so an event exists if and only if the change was committed.
 *
 * The id is the event id: brokers and consumers deduplicate on it.
 */
export class OutboxMessage {
  /** Never gives up: an unpublished event is lost data. Backoff caps at 5 min. */
  static readonly DEFAULT_RETRY_POLICY = RetryPolicy.exponential({ baseDelayMs: 1_000, maxDelayMs: 300_000 });

  private constructor(
    readonly id: string,
    readonly aggregateId: string,
    readonly eventType: string,
    readonly payload: Readonly<Record<string, unknown>>,
    readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt: Date | undefined,
    private _publishedAt: Date | undefined,
    private _lastError: string | undefined,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const payload = JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      Object.freeze(payload),
      event.occurredAt,
      0,
      undefined,
      undefined,
      undefined,
    );
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      state.payload,
      new Date(state.occurredAt),
      state.attempts,
      state.nextAttemptAt === undefined ? undefined : new Date(state.nextAttemptAt),
      state.publishedAt === undefined ? undefined : new Date(state.publishedAt),
      state.lastError,
    );
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  get lastError(): string | undefined {
    return this._lastError;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt.getTime() <= now.getTime());
  }

  markPublished(at: Date): void {
    if (!this.isPending()) {
      throw new InvariantViolationError(`Outbox message ${this.id} was already published`);
    }
    this._publishedAt = at;
    this._lastError = undefined;
  }

  /** Increments attempts and computes the next attempt time (capped exponential backoff). */
  scheduleRetry(now: Date, error?: string, policy: RetryPolicy = OutboxMessage.DEFAULT_RETRY_POLICY): void {
    if (!this.isPending()) {
      throw new InvariantViolationError(`Outbox message ${this.id} was already published`);
    }
    this._attempts += 1;
    this._nextAttemptAt = policy.nextAttemptAt(now, this._attempts);
    this._lastError = error?.slice(0, MAX_ERROR_LENGTH);
  }

  toState(): OutboxMessageState {
    return {
      id: this.id,
      aggregateId: this.aggregateId,
      eventType: this.eventType,
      payload: this.payload,
      occurredAt: this.occurredAt,
      attempts: this._attempts,
      nextAttemptAt: this._nextAttemptAt,
      publishedAt: this._publishedAt,
      lastError: this._lastError,
    };
  }
}
