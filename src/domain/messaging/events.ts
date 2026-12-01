import type { MoneyProps } from '../money/money';
import type { FailureCode } from '../wagering/failure-code';
import type { WagerTransaction, WagerTransactionKind } from '../wagering/wager-transaction';
import type { Wallet } from '../wallet/wallet';
import type { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { InvariantViolationError } from '../shared/domain-error';
import { IntegrationEvent, type EventContext } from './integration-event';

/*
 * Every event uses the wallet id as aggregateId: the wallet is the consistency
 * boundary, so a consumer that partitions by aggregateId sees each wallet's
 * events as one ordered stream (see ARCHITECTURE.md, "Event ordering").
 */

interface TransactionIdentity {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId: string | null;
}

function identityOf(tx: WagerTransaction): TransactionIdentity {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
  };
}

function envelopeProps<T>(aggregateId: string, ctx: EventContext, data: T) {
  return { ...ctx, aggregateId, data };
}

// --- WagerTransactionProcessed ----------------------------------------------

export interface WagerTransactionProcessedData extends TransactionIdentity {
  referenceTransactionId: string | null;
  /** Balance right after the transaction was applied (unchanged for LOSS). */
  balanceAfter: MoneyProps;
  walletVersion: number;
  processedAt: string;
}

/** Any applied transaction, LOSS included. */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(tx: WagerTransaction, wallet: Wallet, ctx: EventContext): WagerTransactionProcessed {
    if (tx.processedAt === undefined || tx.balanceAfter === undefined) {
      throw new InvariantViolationError(`Transaction ${tx.id} is not processed`);
    }
    return new WagerTransactionProcessed(
      envelopeProps(tx.walletId, ctx, {
        ...identityOf(tx),
        referenceTransactionId: tx.referenceTransactionId ?? null,
        balanceAfter: tx.balanceAfter.toJSON(),
        walletVersion: wallet.version,
        processedAt: tx.processedAt.toISOString(),
      }),
    );
  }
}

// --- WagerTransactionRejected -----------------------------------------------

export interface WagerTransactionRejectedData extends TransactionIdentity {
  failureCode: FailureCode;
  rejectedAt: string;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    if (tx.failureCode === undefined) {
      throw new InvariantViolationError(`Transaction ${tx.id} is not rejected`);
    }
    return new WagerTransactionRejected(
      envelopeProps(tx.walletId, ctx, {
        ...identityOf(tx),
        failureCode: tx.failureCode,
        rejectedAt: tx.updatedAt.toISOString(),
      }),
    );
  }
}

// --- WagerTransactionFailed -------------------------------------------------

export interface WagerTransactionFailedData extends TransactionIdentity {
  failureCode: FailureCode;
  failedAt: string;
}

/** Not in the minimum list: emitted so FAILED is as observable as REJECTED. */
export class WagerTransactionFailed extends IntegrationEvent<WagerTransactionFailedData> {
  readonly eventType = 'WagerTransactionFailed';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionFailed {
    if (tx.failureCode === undefined) {
      throw new InvariantViolationError(`Transaction ${tx.id} is not failed`);
    }
    return new WagerTransactionFailed(
      envelopeProps(tx.walletId, ctx, {
        ...identityOf(tx),
        failureCode: tx.failureCode,
        failedAt: tx.updatedAt.toISOString(),
      }),
    );
  }
}

// --- WagerTransactionPendingReference ---------------------------------------

export interface WagerTransactionPendingReferenceData extends TransactionIdentity {
  attempt: number;
  nextAttemptAt: string;
}

/** Emitted on the first attempt only; retries are not news for consumers. */
export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    if (tx.nextReferenceAttemptAt === undefined) {
      throw new InvariantViolationError(`Transaction ${tx.id} is not waiting for a reference`);
    }
    return new WagerTransactionPendingReference(
      envelopeProps(tx.walletId, ctx, {
        ...identityOf(tx),
        attempt: tx.referenceAttempts,
        nextAttemptAt: tx.nextReferenceAttemptAt.toISOString(),
      }),
    );
  }
}

// --- WalletBalanceChanged ---------------------------------------------------

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

/** Only when the balance actually moves; one per ledger entry. */
export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    if (entry.walletId !== wallet.id) {
      throw new InvariantViolationError(`Ledger entry ${entry.id} does not belong to wallet ${wallet.id}`);
    }
    return new WalletBalanceChanged(
      envelopeProps(wallet.id, ctx, {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: entry.walletVersion,
      }),
    );
  }
}
