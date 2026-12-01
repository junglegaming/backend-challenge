import { InboxMessage } from '../../domain/messaging/inbox-message';
import { moneyAt, type MoneyProps } from '../../domain/money/money';
import { DomainValidationError } from '../../domain/shared/domain-error';
import { FailureCode } from '../../domain/wagering/failure-code';
import type { WagerSettlementService } from '../../domain/wagering/wager-settlement.service';
import { WagerTransaction, type SubmittableKind } from '../../domain/wagering/wager-transaction';
import {
  ApplicationError,
  ExternalTransactionIdReusedError,
  IdempotencyKeyReusedError,
  InboxPayloadMismatchError,
  PermanentInfrastructureError,
  UnknownWalletError,
} from '../errors';
import { wagerPayloadHash } from '../idempotency/payload-hash';
import type { Metrics } from '../ports/metrics';
import type { SubmissionSource, TransactionScope } from '../ports/repositories';
import type { AppLogger, Clock, IdGenerator } from '../ports/system';
import type { UnitOfWork } from '../ports/unit-of-work';
import { retryOnConcurrencyConflict } from '../shared/retry';
import { failureEvents, settlementEvents, type EventOrigin } from './settlement-events';

export interface SubmitWagerTransactionCommand {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: SubmittableKind;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId?: string | undefined;
}

export interface InboxContext {
  readonly consumerName: string;
  readonly messageId: string;
  readonly receivedAt: Date;
}

export interface SubmissionContext {
  readonly source: Exclude<SubmissionSource, 'internal'>;
  readonly correlationId: string;
  readonly causationId?: string | undefined;
  /** Present for queue deliveries: deduplicated by (consumerName, messageId). */
  readonly inbox?: InboxContext | undefined;
}

export type SubmissionResult =
  | { readonly type: 'SETTLED'; readonly transaction: WagerTransaction; readonly idempotentReplay: boolean }
  | { readonly type: 'DUPLICATE_MESSAGE'; readonly messageId: string };

const MAX_CONFLICT_ATTEMPTS = 5;

/**
 * Single entry point for wager operations, shared by the HTTP controller and
 * the SQS consumer. One call = one SQL transaction holding the inbox record,
 * the transaction, the balance change, its ledger entry and the outbox events.
 *
 * Concurrency: the wallet row is locked (`SELECT ... FOR UPDATE`) before any
 * decision is taken, so operations on one wallet are serialized across every
 * instance while other wallets proceed in parallel. Idempotency is checked
 * once without the lock (cheap replay path) and again under it, which closes
 * the race between identical concurrent requests.
 */
export class SubmitWagerTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly settlement: WagerSettlementService,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async execute(command: SubmitWagerTransactionCommand, context: SubmissionContext): Promise<SubmissionResult> {
    const startedAt = performance.now();
    const money = moneyAt('money', command.money);
    const payloadHash = wagerPayloadHash({ ...command, money });
    const transactionId = this.ids.next();
    const draft = (createdAt: Date) =>
      WagerTransaction.create({
        id: transactionId,
        providerId: command.providerId,
        externalTransactionId: command.externalTransactionId,
        idempotencyKey: command.idempotencyKey,
        payloadHash,
        walletId: command.walletId,
        playerId: command.playerId,
        roundId: command.roundId,
        gameId: command.gameId,
        kind: command.kind,
        money,
        referenceExternalTransactionId: command.referenceExternalTransactionId,
        createdAt,
      });
    // Reject malformed commands before touching the database.
    draft(this.clock.now());

    let result: SubmissionResult;
    try {
      result = await retryOnConcurrencyConflict(
        () => this.uow.run((scope) => this.process(scope, command, payloadHash, context, draft)),
        { operation: 'submit-wager-transaction', maxAttempts: MAX_CONFLICT_ATTEMPTS, metrics: this.metrics },
      );
    } catch (error) {
      if (error instanceof IdempotencyKeyReusedError || error instanceof ExternalTransactionIdReusedError) {
        this.metrics.idempotencyConflict(context.source, error.code);
      }
      if (!isPermanentFailure(error)) {
        throw error;
      }
      const failed = await this.recordFailure(command, payloadHash, context, draft, error);
      if (failed === undefined) {
        throw error;
      }
      result = { type: 'SETTLED', transaction: failed, idempotentReplay: false };
    }

    this.report(result, context, (performance.now() - startedAt) / 1_000);
    return result;
  }

  private async process(
    scope: TransactionScope,
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
    context: SubmissionContext,
    draft: (createdAt: Date) => WagerTransaction,
  ): Promise<SubmissionResult> {
    const now = this.clock.now();
    if (context.inbox !== undefined) {
      // Committed together with the effects below, so "processed" is literally true.
      const registration = await scope.inbox.register(this.inboxRecord(context.inbox, payloadHash, now));
      if (registration.status === 'DUPLICATE') {
        if (!registration.existing.matchesPayload(payloadHash)) {
          throw new InboxPayloadMismatchError(context.inbox.consumerName, context.inbox.messageId);
        }
        return { type: 'DUPLICATE_MESSAGE', messageId: context.inbox.messageId };
      }
    }

    const replay = await this.findExisting(scope, command, payloadHash);
    if (replay !== undefined) {
      return replay;
    }

    const wallet = await scope.wallets.lockById(command.walletId);
    if (wallet === undefined) {
      throw new UnknownWalletError(command.walletId);
    }
    // Another request with the same key may have committed while we waited.
    const raced = await this.findExisting(scope, command, payloadHash);
    if (raced !== undefined) {
      return raced;
    }

    const transaction = draft(now);
    const reference =
      transaction.referenceExternalTransactionId === undefined
        ? undefined
        : await scope.transactions.findByExternalId(transaction.providerId, transaction.referenceExternalTransactionId);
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

    await scope.transactions.insert(transaction, { correlationId: context.correlationId, source: context.source });
    if (wallet.version !== expectedVersion) {
      await scope.wallets.save(wallet, expectedVersion);
    }
    await scope.outbox.add(settlementEvents(this.ids, this.origin(context, now), transaction, wallet, outcome));
    return { type: 'SETTLED', transaction, idempotentReplay: false };
  }

  /** Replay of a committed operation, or a conflict if the identity was reused. */
  private async findExisting(
    scope: TransactionScope,
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
  ): Promise<SubmissionResult | undefined> {
    // Two lookups, two snapshots (READ COMMITTED): an identical request may
    // commit between them, so a hit by external id is only a conflict when it
    // was stored under a different key.
    const existing =
      (await scope.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey)) ??
      (await scope.transactions.findByExternalId(command.providerId, command.externalTransactionId));
    if (existing === undefined) {
      return undefined;
    }
    if (existing.idempotencyKey !== command.idempotencyKey) {
      throw new ExternalTransactionIdReusedError(command.providerId, command.externalTransactionId, existing.id);
    }
    if (!existing.matchesPayload(payloadHash)) {
      throw new IdempotencyKeyReusedError(command.providerId, command.idempotencyKey, existing.id);
    }
    return { type: 'SETTLED', transaction: existing, idempotentReplay: true };
  }

  /**
   * Best effort: persist the operation as FAILED so the permanent error is
   * auditable and replays get a stable answer. Runs in a fresh transaction
   * because the original one was rolled back.
   */
  private async recordFailure(
    command: SubmitWagerTransactionCommand,
    payloadHash: string,
    context: SubmissionContext,
    draft: (createdAt: Date) => WagerTransaction,
    cause: unknown,
  ): Promise<WagerTransaction | undefined> {
    this.logger.error('wager transaction failed permanently', {
      walletId: command.walletId,
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      error: describe(cause),
    });
    try {
      return await this.uow.run(async (scope) => {
        const now = this.clock.now();
        if (context.inbox !== undefined) {
          const registration = await scope.inbox.register(this.inboxRecord(context.inbox, payloadHash, now));
          if (registration.status === 'DUPLICATE') {
            return undefined;
          }
        }
        const existing =
          (await scope.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey)) ??
          (await scope.transactions.findByExternalId(command.providerId, command.externalTransactionId));
        if (existing !== undefined || (await scope.wallets.findById(command.walletId)) === undefined) {
          return undefined;
        }
        const transaction = draft(now);
        transaction.fail(FailureCode.ProcessingFailed, now);
        await scope.transactions.insert(transaction, { correlationId: context.correlationId, source: context.source });
        await scope.outbox.add(failureEvents(this.ids, this.origin(context, now), transaction));
        return transaction;
      });
    } catch (secondary) {
      this.logger.error('could not record the permanent failure', { error: describe(secondary) });
      return undefined;
    }
  }

  private inboxRecord(inbox: InboxContext, payloadHash: string, processedAt: Date): InboxMessage {
    const message = InboxMessage.receive({ ...inbox, payloadHash });
    message.markProcessed(processedAt);
    return message;
  }

  private origin(context: SubmissionContext, occurredAt: Date): EventOrigin {
    return { correlationId: context.correlationId, causationId: context.causationId, occurredAt };
  }

  private report(result: SubmissionResult, context: SubmissionContext, seconds: number): void {
    if (result.type === 'DUPLICATE_MESSAGE') {
      this.metrics.inboxDuplicate(context.inbox?.consumerName ?? 'unknown');
      this.metrics.processingDuration(seconds, { source: context.source, outcome: 'DUPLICATE_MESSAGE' });
      this.logger.info('duplicate message ignored', { messageId: result.messageId });
      return;
    }
    const { transaction, idempotentReplay } = result;
    const fields = {
      transactionId: transaction.id,
      walletId: transaction.walletId,
      providerId: transaction.providerId,
      kind: transaction.kind,
      status: transaction.status,
      failureCode: transaction.failureCode,
      idempotentReplay,
    };
    if (idempotentReplay) {
      this.metrics.idempotentReplay(context.source);
      this.logger.info('idempotent replay', fields);
    } else {
      this.metrics.transactionSettled({
        kind: transaction.kind,
        status: transaction.status,
        failureCode: transaction.failureCode,
        source: context.source,
      });
      this.logger.info('wager transaction settled', fields);
    }
    this.metrics.processingDuration(seconds, {
      source: context.source,
      outcome: idempotentReplay ? 'REPLAY' : transaction.status,
    });
  }
}

/**
 * Permanent = retrying the same input cannot succeed and it is not the
 * caller's fault: database integrity errors, invariant violations, bugs.
 */
function isPermanentFailure(error: unknown): boolean {
  if (error instanceof PermanentInfrastructureError) {
    return true;
  }
  if (error instanceof ApplicationError || error instanceof DomainValidationError) {
    return false;
  }
  return true;
}

export function describe(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 500);
  }
  return String(error).slice(0, 500);
}
