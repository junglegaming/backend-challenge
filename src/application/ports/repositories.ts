import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { Money } from '../../domain/money/money';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined>;
  /**
   * `SELECT ... FOR UPDATE` on the wallet row. Every operation that touches a
   * wallet goes through this lock, which serializes them per wallet across all
   * instances while leaving other wallets untouched.
   */
  lockById(id: string): Promise<Wallet | undefined>;
  /** Inserts the wallet and the ledger entries it produced when opened. */
  insert(wallet: Wallet): Promise<void>;
  /**
   * Persists a balance change: version-guarded UPDATE plus the uncommitted
   * ledger entries. Throws ConcurrencyConflictError if the version moved.
   */
  save(wallet: Wallet, expectedVersion: number): Promise<void>;
}

/** Transport metadata stored next to a transaction, outside the domain model. */
export interface TransactionMetadata {
  readonly correlationId: string;
  readonly source: SubmissionSource;
}

export type SubmissionSource = 'http' | 'sqs' | 'internal';

export interface PendingReferenceCandidate {
  readonly transactionId: string;
  readonly walletId: string;
  readonly correlationId: string;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  insert(transaction: WagerTransaction, metadata: TransactionMetadata): Promise<void>;
  /** Persists status-related fields; identity fields are immutable (enforced by the schema). */
  update(transaction: WagerTransaction): Promise<void>;
  /** Whether a PROCESSED REFUND/ROLLBACK already points at the given transaction. */
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  /**
   * PENDING_REFERENCE transactions whose backoff elapsed or whose reference
   * has meanwhile reached a terminal status.
   */
  findDuePendingReferences(now: Date, limit: number): Promise<PendingReferenceCandidate[]>;
}

export interface LedgerSummary {
  readonly entryCount: number;
  readonly totalCredits: Money;
  readonly totalDebits: Money;
  readonly lastEntry: WalletLedgerEntry | undefined;
  /** Entries whose balanceBefore differs from the previous entry's balanceAfter. */
  readonly chainBreaks: number;
}

export interface LedgerRepository {
  /** Newest first; `beforeVersion` is the exclusive upper bound (cursor). */
  listPage(walletId: string, options: { beforeVersion?: number | undefined; limit: number }): Promise<WalletLedgerEntry[]>;
  summarize(walletId: string, currency: string): Promise<LedgerSummary>;
}

export type InboxRegistration =
  | { readonly status: 'NEW' }
  | { readonly status: 'DUPLICATE'; readonly existing: InboxMessage };

export interface InboxRepository {
  /**
   * Inserts the message with `ON CONFLICT DO NOTHING`. If another transaction
   * is processing the same message, PostgreSQL makes this call wait for it to
   * commit (-> DUPLICATE) or roll back (-> NEW).
   */
  register(message: InboxMessage): Promise<InboxRegistration>;
}

export interface OutboxStats {
  readonly pending: number;
  readonly oldestPendingAgeSeconds: number;
}

export interface OutboxRepository {
  add(messages: readonly OutboxMessage[]): Promise<void>;
  /** `FOR UPDATE SKIP LOCKED`: concurrent relays never claim the same rows. */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  save(messages: readonly OutboxMessage[]): Promise<void>;
  stats(): Promise<OutboxStats>;
}

/** Repositories bound to one database transaction. */
export interface TransactionScope {
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly ledger: LedgerRepository;
  readonly inbox: InboxRepository;
  readonly outbox: OutboxRepository;
}
