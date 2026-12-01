import { FailureCode } from '../../domain/wagering/failure-code';
import type { WagerSettlementService } from '../../domain/wagering/wager-settlement.service';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import { isRetryable } from '../errors';
import type { Metrics } from '../ports/metrics';
import type { PendingReferenceCandidate } from '../ports/repositories';
import type { AppLogger, Clock, IdGenerator } from '../ports/system';
import type { UnitOfWork } from '../ports/unit-of-work';
import { retryOnConcurrencyConflict } from '../shared/retry';
import { failureEvents, settlementEvents } from './settlement-events';
import { describe } from './submit-wager-transaction.use-case';

export interface ResolutionSummary {
  readonly examined: number;
  readonly processed: number;
  readonly rejected: number;
  readonly stillPending: number;
  readonly skipped: number;
  readonly errors: number;
}

type CandidateOutcome = 'PROCESSED' | 'REJECTED' | 'PENDING_REFERENCE' | 'SKIPPED';

/**
 * Re-evaluates PENDING_REFERENCE transactions. Safe with any number of
 * workers: each candidate is handled under its wallet lock and re-checked
 * after the lock is taken, so a transaction settled by another worker (or by
 * a concurrent request) is simply skipped.
 *
 * Lock order is always wallet first, then transaction rows: the same order
 * as the submit path, so the two never deadlock.
 */
export class ResolvePendingReferencesUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly settlement: WagerSettlementService,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async runOnce(batchSize: number): Promise<ResolutionSummary> {
    const candidates = await this.uow.run(
      (scope) => scope.transactions.findDuePendingReferences(this.clock.now(), batchSize),
      { readOnly: true },
    );
    const counts = { processed: 0, rejected: 0, stillPending: 0, skipped: 0, errors: 0 };
    for (const candidate of candidates) {
      try {
        const outcome = await retryOnConcurrencyConflict(() => this.resolve(candidate), {
          operation: 'resolve-pending-reference',
          maxAttempts: 3,
          metrics: this.metrics,
        });
        this.metrics.pendingReferenceResolved(outcome);
        if (outcome === 'PROCESSED') counts.processed += 1;
        else if (outcome === 'REJECTED') counts.rejected += 1;
        else if (outcome === 'PENDING_REFERENCE') counts.stillPending += 1;
        else counts.skipped += 1;
      } catch (error) {
        counts.errors += 1;
        if (isRetryable(error)) {
          // Left as is: the next poll picks it up again.
          this.logger.warn('pending reference resolution deferred', {
            transactionId: candidate.transactionId,
            error: describe(error),
          });
        } else {
          await this.fail(candidate, error);
        }
      }
    }
    return { examined: candidates.length, ...counts };
  }

  private resolve(candidate: PendingReferenceCandidate): Promise<CandidateOutcome> {
    return this.uow.run(async (scope) => {
      const wallet = await scope.wallets.lockById(candidate.walletId);
      const transaction = await scope.transactions.findById(candidate.transactionId);
      if (wallet === undefined || transaction === undefined) {
        return 'SKIPPED';
      }
      if (transaction.status !== WagerTransactionStatus.PendingReference) {
        return 'SKIPPED';
      }
      const now = this.clock.now();
      const reference = await scope.transactions.findByExternalId(
        transaction.providerId,
        transaction.referenceExternalTransactionId ?? '',
      );
      const due = (transaction.nextReferenceAttemptAt?.getTime() ?? 0) <= now.getTime();
      if (!due && !(reference?.isTerminal() ?? false)) {
        return 'SKIPPED';
      }
      const referenceAlreadyReversed =
        reference !== undefined && transaction.isReversal()
          ? await scope.transactions.hasProcessedReversal(reference.id)
          : false;

      const expectedVersion = wallet.version;
      const outcome = this.settlement.settle({
        transaction,
        wallet,
        reference,
        referenceAlreadyReversed,
        ledgerEntryId: this.ids.next(),
        at: now,
      });

      await scope.transactions.update(transaction);
      if (wallet.version !== expectedVersion) {
        await scope.wallets.save(wallet, expectedVersion);
      }
      await scope.outbox.add(
        settlementEvents(
          this.ids,
          { correlationId: candidate.correlationId, causationId: transaction.id, occurredAt: now },
          transaction,
          wallet,
          outcome,
        ),
      );
      if (outcome.type !== 'PENDING_REFERENCE') {
        this.metrics.transactionSettled({
          kind: transaction.kind,
          status: transaction.status,
          failureCode: transaction.failureCode,
          source: 'internal',
        });
        this.logger.info('pending reference settled', {
          transactionId: transaction.id,
          walletId: transaction.walletId,
          providerId: transaction.providerId,
          status: transaction.status,
          failureCode: transaction.failureCode,
          attempts: transaction.referenceAttempts,
        });
      }
      return outcome.type;
    });
  }

  /** A permanent error must not keep the worker spinning on the same row forever. */
  private async fail(candidate: PendingReferenceCandidate, cause: unknown): Promise<void> {
    this.logger.error('pending reference failed permanently', {
      transactionId: candidate.transactionId,
      walletId: candidate.walletId,
      error: describe(cause),
    });
    try {
      await this.uow.run(async (scope) => {
        await scope.wallets.lockById(candidate.walletId);
        const transaction = await scope.transactions.findById(candidate.transactionId);
        if (transaction?.status !== WagerTransactionStatus.PendingReference) {
          return;
        }
        const now = this.clock.now();
        transaction.fail(FailureCode.ProcessingFailed, now);
        await scope.transactions.update(transaction);
        await scope.outbox.add(
          failureEvents(
            this.ids,
            { correlationId: candidate.correlationId, causationId: transaction.id, occurredAt: now },
            transaction,
          ),
        );
      });
      this.metrics.transactionSettled({
        kind: 'UNKNOWN',
        status: WagerTransactionStatus.Failed,
        failureCode: FailureCode.ProcessingFailed,
        source: 'internal',
      });
    } catch (secondary) {
      this.logger.error('could not mark pending reference as failed', {
        transactionId: candidate.transactionId,
        error: describe(secondary),
      });
    }
  }
}
