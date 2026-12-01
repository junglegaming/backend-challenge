import type { ReconciliationReport } from '../../application/wallet/reconcile-wallet.use-case';
import type { MoneyProps } from '../../domain/money/money';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';

export function walletView(wallet: Wallet) {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    balance: wallet.balance.toJSON(),
    version: wallet.version,
    createdAt: wallet.createdAt.toISOString(),
    updatedAt: wallet.updatedAt.toISOString(),
  };
}

export function ledgerEntryView(entry: WalletLedgerEntry) {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    direction: entry.direction,
    money: entry.money.toJSON(),
    balanceBefore: entry.balanceBefore.toJSON(),
    balanceAfter: entry.balanceAfter.toJSON(),
    walletVersion: entry.walletVersion,
    createdAt: entry.createdAt.toISOString(),
  };
}

export function transactionView(transaction: WagerTransaction) {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
    referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    status: transaction.status,
    failureCode: transaction.failureCode ?? null,
    balance: transaction.balanceAfter?.toJSON() ?? null,
    referenceAttempts: transaction.referenceAttempts,
    nextReferenceAttemptAt: transaction.nextReferenceAttemptAt?.toISOString() ?? null,
    createdAt: transaction.createdAt.toISOString(),
    updatedAt: transaction.updatedAt.toISOString(),
    processedAt: transaction.processedAt?.toISOString() ?? null,
  };
}

export interface SubmissionView {
  transactionId: string;
  status: WagerTransactionStatus;
  failureCode?: string;
  balance: MoneyProps | null;
  idempotentReplay: boolean;
}

export function submissionView(transaction: WagerTransaction, idempotentReplay: boolean): SubmissionView {
  return {
    transactionId: transaction.id,
    status: transaction.status,
    ...(transaction.failureCode === undefined ? {} : { failureCode: transaction.failureCode }),
    balance: transaction.balanceAfter?.toJSON() ?? null,
    idempotentReplay,
  };
}

/**
 * The same status for the first answer and for every replay, so a provider
 * can branch on the code alone:
 *
 *   201 PROCESSED          applied
 *   202 PENDING_REFERENCE  accepted, waiting for the referenced transaction
 *   422 REJECTED           business rule violation (terminal; see failureCode)
 *   500 FAILED             permanent processing failure (terminal, audited)
 */
export function submissionStatusCode(status: WagerTransactionStatus): number {
  switch (status) {
    case WagerTransactionStatus.Processed:
      return 201;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    case WagerTransactionStatus.Failed:
      return 500;
  }
}

export function reconciliationView(report: ReconciliationReport) {
  return {
    walletId: report.walletId,
    storedBalance: report.storedBalance.toJSON(),
    calculatedBalance: report.calculatedBalance.toJSON(),
    difference: report.difference.toJSON(),
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
    walletVersion: report.walletVersion,
    lastEntryVersion: report.lastEntryVersion,
    chainBreaks: report.chainBreaks,
    checkedAt: report.checkedAt.toISOString(),
  };
}
