import { LockMode } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import { ConcurrencyConflictError } from '../../application/errors';
import type { Metrics } from '../../application/ports/metrics';
import type {
  InboxRegistration,
  InboxRepository,
  LedgerRepository,
  LedgerSummary,
  OutboxRepository,
  OutboxStats,
  PendingReferenceCandidate,
  TransactionMetadata,
  TransactionScope,
  WagerTransactionRepository,
  WalletRepository,
} from '../../application/ports/repositories';
import type { InboxMessage } from '../../domain/messaging/inbox-message';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import { Money } from '../../domain/money/money';
import { TERMINAL_STATUSES, WagerTransactionKind, WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import {
  InboxMessageSchema,
  LedgerEntrySchema,
  OutboxMessageSchema,
  WagerTransactionSchema,
  WalletSchema,
  type OutboxMessageRecord,
} from './entities';
import {
  ledgerEntryRecord,
  toInboxMessage,
  toLedgerEntry,
  toOutboxMessage,
  toWagerTransaction,
  toWallet,
  transactionStateColumns,
  wagerTransactionRecord,
  walletRecord,
} from './mappers';

class MikroOrmWalletRepository implements WalletRepository {
  constructor(
    private readonly em: EntityManager,
    private readonly metrics: Metrics,
  ) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletSchema, { id });
    return record === null ? undefined : toWallet(record);
  }

  async findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletSchema, { playerId, currency });
    return record === null ? undefined : toWallet(record);
  }

  async lockById(id: string): Promise<Wallet | undefined> {
    const startedAt = performance.now();
    // refresh: never answer from the identity map; the lock must hit the row.
    const record = await this.em.findOne(WalletSchema, { id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true });
    this.metrics.walletLockWait((performance.now() - startedAt) / 1_000);
    return record === null ? undefined : toWallet(record);
  }

  async insert(wallet: Wallet): Promise<void> {
    await this.em.insert(WalletSchema, walletRecord(wallet));
    await this.appendEntries(wallet.pullUncommittedEntries());
  }

  async save(wallet: Wallet, expectedVersion: number): Promise<void> {
    // Defence in depth: the row is already locked, but the version guard makes
    // a lost update impossible even if a caller forgot the lock.
    const affected = await this.em.nativeUpdate(
      WalletSchema,
      { id: wallet.id, version: expectedVersion },
      { balance: wallet.balance.amount, version: wallet.version, updatedAt: wallet.updatedAt },
    );
    if (affected !== 1) {
      this.metrics.lockConflict('optimistic_version');
      throw new ConcurrencyConflictError(`Wallet ${wallet.id} moved past version ${expectedVersion}`, 'optimistic_version');
    }
    await this.appendEntries(wallet.pullUncommittedEntries());
  }

  private async appendEntries(entries: readonly WalletLedgerEntry[]): Promise<void> {
    if (entries.length > 0) {
      await this.em.insertMany(LedgerEntrySchema, entries.map(ledgerEntryRecord));
    }
  }
}

class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, { id }, { refresh: true });
    return record === null ? undefined : toWagerTransaction(record);
  }

  async findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, { providerId, idempotencyKey }, { refresh: true });
    return record === null ? undefined : toWagerTransaction(record);
  }

  async findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, { providerId, externalTransactionId }, { refresh: true });
    return record === null ? undefined : toWagerTransaction(record);
  }

  async insert(transaction: WagerTransaction, metadata: TransactionMetadata): Promise<void> {
    await this.em.insert(WagerTransactionSchema, wagerTransactionRecord(transaction, metadata));
  }

  async update(transaction: WagerTransaction): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id: transaction.id, status: { $nin: [...TERMINAL_STATUSES] } },
      transactionStateColumns(transaction),
    );
    if (affected !== 1) {
      throw new ConcurrencyConflictError(`Transaction ${transaction.id} was settled concurrently`, 'transaction_settled');
    }
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionSchema, {
      referenceTransactionId,
      status: WagerTransactionStatus.Processed,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
    });
    return count > 0;
  }

  async findDuePendingReferences(now: Date, limit: number): Promise<PendingReferenceCandidate[]> {
    const rows = await this.em.execute<{ id: string; wallet_id: string; correlation_id: string }[]>(
      `select p.id, p.wallet_id, p.correlation_id
         from wager_transactions p
        where p.status = 'PENDING_REFERENCE'
          and (p.next_reference_attempt_at <= ?
               or exists (select 1
                            from wager_transactions r
                           where r.provider_id = p.provider_id
                             and r.external_transaction_id = p.reference_external_transaction_id
                             and r.status in ('PROCESSED', 'REJECTED', 'FAILED')))
        order by p.next_reference_attempt_at
        limit ?`,
      [now, limit],
    );
    return rows.map((row) => ({ transactionId: row.id, walletId: row.wallet_id, correlationId: row.correlation_id }));
  }
}

class MikroOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async listPage(
    walletId: string,
    options: { beforeVersion?: number | undefined; limit: number },
  ): Promise<WalletLedgerEntry[]> {
    const records = await this.em.find(
      LedgerEntrySchema,
      options.beforeVersion === undefined ? { walletId } : { walletId, walletVersion: { $lt: options.beforeVersion } },
      { orderBy: { walletVersion: 'desc' }, limit: options.limit },
    );
    return records.map(toLedgerEntry);
  }

  async summarize(walletId: string, currency: string): Promise<LedgerSummary> {
    const [row] = await this.em.execute<
      { entry_count: number; total_credits: string; total_debits: string; chain_breaks: number }[]
    >(
      `with ordered as (
         select direction, amount, balance_before,
                lag(balance_after) over (order by wallet_version) as previous_after
           from wallet_ledger_entries
          where wallet_id = ?
       )
       select count(*)::int                                                       as entry_count,
              coalesce(sum(amount) filter (where direction = 'CREDIT'), 0)::text as total_credits,
              coalesce(sum(amount) filter (where direction = 'DEBIT'), 0)::text  as total_debits,
              count(*) filter (where balance_before <> coalesce(previous_after, 0))::int as chain_breaks
         from ordered`,
      [walletId],
    );
    const last = await this.em.findOne(LedgerEntrySchema, { walletId }, { orderBy: { walletVersion: 'desc' } });
    return {
      entryCount: row?.entry_count ?? 0,
      totalCredits: Money.from({ amount: row?.total_credits ?? '0', currency }),
      totalDebits: Money.from({ amount: row?.total_debits ?? '0', currency }),
      lastEntry: last === null ? undefined : toLedgerEntry(last),
      chainBreaks: row?.chain_breaks ?? 0,
    };
  }
}

class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async register(message: InboxMessage): Promise<InboxRegistration> {
    const inserted = await this.em.execute<{ message_id: string }[]>(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       values (?, ?, ?, ?, ?)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt, message.processedAt ?? null],
    );
    if (inserted.length === 1) {
      return { status: 'NEW' };
    }
    const existing = await this.em.findOneOrFail(
      InboxMessageSchema,
      { consumerName: message.consumerName, messageId: message.messageId },
      { refresh: true },
    );
    return { status: 'DUPLICATE', existing: toInboxMessage(existing) };
  }
}

class MikroOrmOutboxRepository implements OutboxRepository {
  /** Records claimed in this unit of work, managed by the identity map. */
  private readonly claimed = new Map<string, OutboxMessageRecord>();

  constructor(private readonly em: EntityManager) {}

  async add(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    await this.em.insertMany(
      OutboxMessageSchema,
      messages.map((message) => ({
        id: message.id,
        aggregateId: message.aggregateId,
        eventType: message.eventType,
        payload: { ...message.payload },
        occurredAt: message.occurredAt,
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt ?? message.occurredAt,
        publishedAt: message.publishedAt ?? null,
        lastError: message.lastError ?? null,
      })),
    );
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const records = await this.em.find(
      OutboxMessageSchema,
      { publishedAt: null, nextAttemptAt: { $lte: now } },
      {
        orderBy: [{ nextAttemptAt: 'asc' }, { seq: 'asc' }],
        limit,
        lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE,
      },
    );
    for (const record of records) {
      this.claimed.set(record.id, record);
    }
    return records.map(toOutboxMessage);
  }

  /** Copies the new state onto the managed records; the unit of work flushes the change sets. */
  async save(messages: readonly OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      const record = this.claimed.get(message.id);
      if (record === undefined) {
        throw new Error(`Outbox message ${message.id} was not claimed in this unit of work`);
      }
      record.attempts = message.attempts;
      record.nextAttemptAt = message.nextAttemptAt ?? record.nextAttemptAt;
      record.publishedAt = message.publishedAt ?? null;
      record.lastError = message.lastError ?? null;
    }
    await this.em.flush();
  }

  async stats(): Promise<OutboxStats> {
    const [row] = await this.em.execute<{ pending: number; oldest_age_seconds: number }[]>(
      `select count(*)::int as pending,
              coalesce(extract(epoch from now() - min(occurred_at)), 0)::float8 as oldest_age_seconds
         from outbox_messages
        where published_at is null`,
    );
    return { pending: row?.pending ?? 0, oldestPendingAgeSeconds: row?.oldest_age_seconds ?? 0 };
  }
}

export function createTransactionScope(em: EntityManager, metrics: Metrics): TransactionScope {
  return {
    wallets: new MikroOrmWalletRepository(em, metrics),
    transactions: new MikroOrmWagerTransactionRepository(em),
    ledger: new MikroOrmLedgerRepository(em),
    inbox: new MikroOrmInboxRepository(em),
    outbox: new MikroOrmOutboxRepository(em),
  };
}
