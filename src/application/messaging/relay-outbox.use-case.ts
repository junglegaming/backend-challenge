import type { OutboxStats } from '../ports/repositories';
import type { Metrics } from '../ports/metrics';
import type { AppLogger, Clock, EventPublisher } from '../ports/system';
import type { UnitOfWork } from '../ports/unit-of-work';

export interface RelayReport {
  readonly claimed: number;
  readonly published: number;
  readonly failed: number;
}

/**
 * Publishes committed outbox messages. Rows are claimed with
 * `FOR UPDATE SKIP LOCKED` and stay locked while the batch is published, so
 * concurrent relays split the work instead of duplicating it. If the process
 * dies mid-batch the transaction aborts, the locks are released and another
 * instance publishes the same rows again: delivery is at-least-once and the
 * event id (also the broker deduplication id) makes duplicates harmless.
 */
export class RelayOutboxUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  publishBatch(limit: number): Promise<RelayReport> {
    return this.uow.run(async (scope) => {
      const messages = await scope.outbox.claimDue(this.clock.now(), limit);
      if (messages.length === 0) {
        return { claimed: 0, published: 0, failed: 0 };
      }

      const report = await this.publisher.publish(messages);
      const published = new Set(report.published);
      const failures = new Map(report.failed.map((failure) => [failure.id, failure.error]));
      const now = this.clock.now();
      const delays: number[] = [];

      for (const message of messages) {
        if (published.has(message.id)) {
          message.markPublished(now);
          delays.push((now.getTime() - message.occurredAt.getTime()) / 1_000);
        } else {
          message.scheduleRetry(now, failures.get(message.id) ?? 'not acknowledged by the broker');
        }
      }
      await scope.outbox.save(messages);

      const failed = messages.length - delays.length;
      this.metrics.outboxPublished(delays.length, delays);
      if (failed > 0) {
        this.metrics.outboxPublishFailed(failed);
        this.logger.warn('outbox messages not published, retry scheduled', {
          failed,
          sample: [...failures.values()][0],
        });
      }
      return { claimed: messages.length, published: delays.length, failed };
    });
  }

  async sampleState(): Promise<OutboxStats> {
    const stats = await this.uow.run((scope) => scope.outbox.stats(), { readOnly: true });
    this.metrics.outboxState(stats.pending, stats.oldestPendingAgeSeconds);
    return stats;
  }
}
