import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Metrics } from '../../application/ports/metrics';
import type { SubmissionSource } from '../../application/ports/repositories';

const LATENCY_BUCKETS = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const DELAY_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];

/**
 * Prometheus implementation of the application metrics, exposed on /metrics.
 * Label values are closed sets (kinds, statuses, failure codes, reasons), so
 * cardinality stays bounded.
 */
export class PrometheusMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Wager transactions that reached a status, by kind, status, failure code and entry point',
    labelNames: ['kind', 'status', 'failure_code', 'source'] as const,
    registers: [this.registry],
  });
  private readonly replays = new Counter({
    name: 'wagering_idempotent_replays_total',
    help: 'Duplicate submissions answered with the original result',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });
  private readonly idempotencyConflicts = new Counter({
    name: 'wagering_idempotency_conflicts_total',
    help: 'Idempotency keys or external ids reused with a different payload',
    labelNames: ['source', 'reason'] as const,
    registers: [this.registry],
  });
  private readonly inboxDuplicates = new Counter({
    name: 'wagering_inbox_duplicates_total',
    help: 'Queue messages already processed (redeliveries) detected by the inbox',
    labelNames: ['consumer'] as const,
    registers: [this.registry],
  });
  private readonly duration = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'Time to process a wager submission, end to end inside the service',
    labelNames: ['source', 'outcome'] as const,
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });
  private readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Units of work retried after losing a race',
    labelNames: ['operation', 'reason'] as const,
    registers: [this.registry],
  });
  private readonly lockConflicts = new Counter({
    name: 'wagering_concurrency_conflicts_total',
    help: 'Lock timeouts, deadlocks, serialization failures, version and unique-key races',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });
  private readonly lockWait = new Histogram({
    name: 'wagering_wallet_lock_wait_seconds',
    help: 'Time spent acquiring the wallet row lock (SELECT ... FOR UPDATE)',
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  private readonly pendingReferences = new Counter({
    name: 'wagering_pending_reference_resolutions_total',
    help: 'Outcomes of PENDING_REFERENCE re-evaluations',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  private readonly reconciliations = new Counter({
    name: 'wagering_reconciliations_total',
    help: 'Wallet reconciliations, by result',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });
  private readonly divergences = new Counter({
    name: 'wagering_reconciliation_divergences_total',
    help: 'Reconciliations where the materialized balance disagreed with the ledger',
    registers: [this.registry],
  });
  private readonly outboxPublishedTotal = new Counter({
    name: 'outbox_published_total',
    help: 'Outbox messages published to the broker',
    registers: [this.registry],
  });
  private readonly outboxFailures = new Counter({
    name: 'outbox_publish_failures_total',
    help: 'Outbox publish attempts that failed and were rescheduled',
    registers: [this.registry],
  });
  private readonly outboxDelay = new Histogram({
    name: 'outbox_publish_delay_seconds',
    help: 'Time between an event being committed and being published',
    buckets: DELAY_BUCKETS,
    registers: [this.registry],
  });
  private readonly outboxPending = new Gauge({
    name: 'outbox_pending_messages',
    help: 'Unpublished outbox messages (sampled)',
    registers: [this.registry],
  });
  private readonly outboxLag = new Gauge({
    name: 'outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox message (sampled)',
    registers: [this.registry],
  });
  private readonly sqsMessages = new Counter({
    name: 'sqs_messages_total',
    help: 'Messages handled by the consumer, by outcome (acked, duplicate, retried, released, dead_lettered)',
    labelNames: ['queue', 'outcome'] as const,
    registers: [this.registry],
  });
  private readonly deadLetters = new Counter({
    name: 'sqs_dead_lettered_total',
    help: 'Messages moved to the dead-letter queue, by reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });
  readonly dlqDepth = new Gauge({
    name: 'sqs_dlq_messages',
    help: 'Approximate number of messages waiting in the dead-letter queue (sampled)',
    registers: [this.registry],
  });

  constructor(options: { instanceId: string; collectProcessMetrics?: boolean }) {
    this.registry.setDefaultLabels({ instance: options.instanceId });
    if (options.collectProcessMetrics ?? true) {
      collectDefaultMetrics({ register: this.registry });
    }
  }

  transactionSettled(labels: { kind: string; status: string; failureCode?: string | undefined; source: SubmissionSource }): void {
    this.transactions.inc({
      kind: labels.kind,
      status: labels.status,
      failure_code: labels.failureCode ?? 'none',
      source: labels.source,
    });
  }

  idempotentReplay(source: SubmissionSource): void {
    this.replays.inc({ source });
  }

  idempotencyConflict(source: SubmissionSource, reason: string): void {
    this.idempotencyConflicts.inc({ source, reason });
  }

  inboxDuplicate(consumer: string): void {
    this.inboxDuplicates.inc({ consumer });
  }

  processingDuration(seconds: number, labels: { source: SubmissionSource; outcome: string }): void {
    this.duration.observe(labels, seconds);
  }

  retry(operation: string, reason: string): void {
    this.retries.inc({ operation, reason });
  }

  lockConflict(reason: string): void {
    this.lockConflicts.inc({ reason });
  }

  walletLockWait(seconds: number): void {
    this.lockWait.observe(seconds);
  }

  pendingReferenceResolved(outcome: string): void {
    this.pendingReferences.inc({ outcome });
  }

  reconciliation(consistent: boolean): void {
    this.reconciliations.inc({ result: consistent ? 'consistent' : 'divergent' });
    if (!consistent) {
      this.divergences.inc();
    }
  }

  outboxPublished(count: number, delaysSeconds: readonly number[]): void {
    if (count > 0) {
      this.outboxPublishedTotal.inc(count);
    }
    for (const delay of delaysSeconds) {
      this.outboxDelay.observe(delay);
    }
  }

  outboxPublishFailed(count: number): void {
    this.outboxFailures.inc(count);
  }

  outboxState(pending: number, oldestAgeSeconds: number): void {
    this.outboxPending.set(pending);
    this.outboxLag.set(oldestAgeSeconds);
  }

  sqsMessage(queue: string, outcome: string): void {
    this.sqsMessages.inc({ queue, outcome });
  }

  deadLettered(reason: string): void {
    this.deadLetters.inc({ reason });
  }
}
