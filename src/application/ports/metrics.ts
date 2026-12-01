import type { SubmissionSource } from './repositories';

/** Metrics the application layer reports; the adapter decides the backend. */
export interface Metrics {
  transactionSettled(labels: { kind: string; status: string; failureCode?: string | undefined; source: SubmissionSource }): void;
  idempotentReplay(source: SubmissionSource): void;
  idempotencyConflict(source: SubmissionSource, reason: string): void;
  inboxDuplicate(consumer: string): void;
  processingDuration(seconds: number, labels: { source: SubmissionSource; outcome: string }): void;
  retry(operation: string, reason: string): void;
  lockConflict(reason: string): void;
  /** Time spent waiting for the wallet row lock (contention on hot wallets). */
  walletLockWait(seconds: number): void;
  pendingReferenceResolved(outcome: string): void;
  reconciliation(consistent: boolean): void;
  outboxPublished(count: number, delaysSeconds: readonly number[]): void;
  outboxPublishFailed(count: number): void;
  outboxState(pending: number, oldestAgeSeconds: number): void;
  sqsMessage(queue: string, outcome: string): void;
  deadLettered(reason: string): void;
}

/** Used by tests and by code paths that run before the adapter is ready. */
export const NOOP_METRICS: Metrics = {
  transactionSettled: () => undefined,
  idempotentReplay: () => undefined,
  idempotencyConflict: () => undefined,
  inboxDuplicate: () => undefined,
  processingDuration: () => undefined,
  retry: () => undefined,
  lockConflict: () => undefined,
  walletLockWait: () => undefined,
  pendingReferenceResolved: () => undefined,
  reconciliation: () => undefined,
  outboxPublished: () => undefined,
  outboxPublishFailed: () => undefined,
  outboxState: () => undefined,
  sqsMessage: () => undefined,
  deadLettered: () => undefined,
};
