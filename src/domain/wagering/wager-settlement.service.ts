import { InvariantViolationError } from '../shared/domain-error';
import type { RetryPolicy } from '../shared/retry-policy';
import type { Wallet } from '../wallet/wallet';
import { LedgerDirection, type WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';
import { WagerTransactionStatus, type WagerTransaction } from './wager-transaction';

export interface SettlementRequest {
  readonly transaction: WagerTransaction;
  /** The wallet the transaction targets, already locked by the caller. */
  readonly wallet: Wallet;
  /** Resolved by (providerId, referenceExternalTransactionId); undefined when absent. */
  readonly reference: WagerTransaction | undefined;
  /** Whether a PROCESSED REFUND/ROLLBACK already points at `reference`. */
  readonly referenceAlreadyReversed: boolean;
  /** Id for the ledger entry, in case the settlement moves money. */
  readonly ledgerEntryId: string;
  readonly at: Date;
}

export type SettlementOutcome =
  | { readonly type: 'PROCESSED'; readonly entry: WalletLedgerEntry | undefined }
  | { readonly type: 'REJECTED'; readonly code: FailureCode }
  | { readonly type: 'PENDING_REFERENCE' };

type ReferenceResolution =
  | { readonly type: 'RESOLVED'; readonly reference: WagerTransaction | undefined }
  | { readonly type: 'UNRESOLVED'; readonly outcome: SettlementOutcome };

/**
 * Applies one wager transaction to its wallet. Stateless domain service: all
 * the data it needs is loaded (and locked) by the application layer, and all
 * the effects end up in the two aggregates it receives.
 *
 * Rules are evaluated in a fixed order, so a request that breaks several of
 * them always gets the same failure code:
 *   1. wallet ownership and currency;
 *   2. reference (presence, status, kind, scope, amount, single reversal);
 *   3. balance effect (insufficient funds, limit).
 */
export class WagerSettlementService {
  constructor(private readonly referenceRetryPolicy: RetryPolicy) {}

  settle(request: SettlementRequest): SettlementOutcome {
    const { transaction: tx, wallet, at } = request;
    if (tx.walletId !== wallet.id) {
      throw new InvariantViolationError(`Transaction ${tx.id} does not target wallet ${wallet.id}`);
    }

    if (tx.playerId !== wallet.playerId) {
      return this.reject(tx, wallet, FailureCode.WalletPlayerMismatch, at);
    }
    if (!wallet.acceptsCurrency(tx.money.currency)) {
      return this.reject(tx, wallet, FailureCode.CurrencyMismatch, at);
    }

    const resolution = this.resolveReference(request);
    if (resolution.type === 'UNRESOLVED') {
      return resolution.outcome;
    }
    const { reference } = resolution;

    if (!tx.affectsBalance()) {
      tx.markProcessed(reference?.id, at, wallet.balance);
      return { type: 'PROCESSED', entry: undefined };
    }

    const movement = { entryId: request.ledgerEntryId, transactionId: tx.id, money: tx.money, at };
    if (tx.ledgerDirectionFor(reference) === LedgerDirection.Debit) {
      if (!wallet.canDebit(tx.money)) {
        // A reversal that cannot be paid is an operational incident, not a
        // player trying to bet more than they have: keep the codes apart.
        const code = tx.isReversal() ? FailureCode.ReversalInsufficientFunds : FailureCode.InsufficientFunds;
        return this.reject(tx, wallet, code, at);
      }
      const entry = wallet.debit(movement);
      tx.markProcessed(reference?.id, at, wallet.balance);
      return { type: 'PROCESSED', entry };
    }

    if (!wallet.canCredit(tx.money)) {
      return this.reject(tx, wallet, FailureCode.BalanceLimitExceeded, at);
    }
    const entry = wallet.credit(movement);
    tx.markProcessed(reference?.id, at, wallet.balance);
    return { type: 'PROCESSED', entry };
  }

  private resolveReference(request: SettlementRequest): ReferenceResolution {
    const { transaction: tx, wallet, reference, at } = request;
    if (!tx.hasReference()) {
      return { type: 'RESOLVED', reference: undefined };
    }

    if (reference === undefined) {
      const attempt = tx.referenceAttempts + 1;
      if (this.referenceRetryPolicy.isExhausted(attempt)) {
        return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceNotFound, at) };
      }
      tx.markPendingReference(at, this.referenceRetryPolicy.nextAttemptAt(at, attempt));
      return { type: 'UNRESOLVED', outcome: { type: 'PENDING_REFERENCE' } };
    }

    if (
      reference.providerId !== tx.providerId ||
      reference.externalTransactionId !== tx.referenceExternalTransactionId
    ) {
      throw new InvariantViolationError(`Reference of ${tx.id} was resolved to the wrong transaction`);
    }

    if (!reference.isTerminal()) {
      // The reference exists but is itself waiting. Its own window is bounded,
      // so we keep waiting without consuming the "not found" budget.
      const attempt = tx.referenceAttempts + 1;
      tx.markPendingReference(at, this.referenceRetryPolicy.nextAttemptAt(at, attempt));
      return { type: 'UNRESOLVED', outcome: { type: 'PENDING_REFERENCE' } };
    }
    if (reference.status !== WagerTransactionStatus.Processed) {
      return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceNotProcessed, at) };
    }
    if (!tx.acceptsReferenceKind(reference.kind)) {
      return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceKindNotAllowed, at) };
    }
    const sameScope =
      reference.playerId === tx.playerId &&
      reference.walletId === tx.walletId &&
      reference.money.currency === tx.money.currency &&
      reference.roundId === tx.roundId;
    if (!sameScope) {
      return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceScopeMismatch, at) };
    }
    if (tx.isReversal()) {
      if (!tx.money.equals(reference.money)) {
        return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceAmountMismatch, at) };
      }
      if (request.referenceAlreadyReversed) {
        return { type: 'UNRESOLVED', outcome: this.reject(tx, wallet, FailureCode.ReferenceAlreadyReversed, at) };
      }
    }
    return { type: 'RESOLVED', reference };
  }

  private reject(tx: WagerTransaction, wallet: Wallet, code: FailureCode, at: Date): SettlementOutcome {
    tx.reject(code, at, wallet.balance);
    return { type: 'REJECTED', code };
  }
}
