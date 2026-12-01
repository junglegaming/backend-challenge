import { BigIntType, DecimalType, EntitySchema } from '@mikro-orm/core';

/*
 * Persistence records. They mirror the tables one to one and carry no
 * behaviour: repositories map them to domain objects through the domain's
 * `rehydrate` factories, so the domain never depends on MikroORM.
 *
 * Money columns use DecimalType('string'): NUMERIC(20, 2) travels as an
 * exact decimal string ("975.00") and never passes through a JS number.
 */

export interface WalletRecord {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WagerTransactionRecord {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  status: string;
  failureCode: string | null;
  /** Wallet balance observed at settlement, in the wallet currency. */
  balanceAfter: string | null;
  balanceAfterCurrency: string | null;
  referenceAttempts: number;
  nextReferenceAttemptAt: Date | null;
  correlationId: string;
  source: string;
  createdAt: Date;
  updatedAt: Date;
  processedAt: Date | null;
}

export interface LedgerEntryRecord {
  id: string;
  walletId: string;
  currency: string;
  transactionId: string;
  direction: string;
  amount: string;
  balanceBefore: string;
  balanceAfter: string;
  walletVersion: number;
  createdAt: Date;
}

export interface InboxMessageRecord {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt: Date | null;
}

export interface OutboxMessageRecord {
  id: string;
  /** Commit-order sequence, assigned by the database. */
  seq?: number;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date;
  publishedAt: Date | null;
  lastError: string | null;
}

const money = () => ({ type: new DecimalType('string'), columnType: 'numeric(20,2)' });
const nullableMoney = () => ({ ...money(), nullable: true });
const timestamp = () => ({ type: 'datetime', columnType: 'timestamptz' });
const nullableTimestamp = () => ({ ...timestamp(), nullable: true });
const text = () => ({ type: 'text' });
const nullableText = () => ({ type: 'text', nullable: true });

export const WalletSchema = new EntitySchema<WalletRecord>({
  name: 'WalletRecord',
  tableName: 'wallets',
  properties: {
    id: { type: 'uuid', primary: true },
    playerId: { type: 'uuid' },
    currency: text(),
    balance: money(),
    version: { type: new BigIntType('number') },
    createdAt: timestamp(),
    updatedAt: timestamp(),
  },
});

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRecord>({
  name: 'WagerTransactionRecord',
  tableName: 'wager_transactions',
  properties: {
    id: { type: 'uuid', primary: true },
    providerId: text(),
    externalTransactionId: text(),
    idempotencyKey: text(),
    payloadHash: text(),
    walletId: { type: 'uuid' },
    playerId: { type: 'uuid' },
    roundId: text(),
    gameId: text(),
    kind: text(),
    amount: money(),
    currency: text(),
    referenceExternalTransactionId: nullableText(),
    referenceTransactionId: { type: 'uuid', nullable: true },
    status: text(),
    failureCode: nullableText(),
    balanceAfter: nullableMoney(),
    balanceAfterCurrency: nullableText(),
    referenceAttempts: { type: 'integer' },
    nextReferenceAttemptAt: nullableTimestamp(),
    correlationId: text(),
    source: text(),
    createdAt: timestamp(),
    updatedAt: timestamp(),
    processedAt: nullableTimestamp(),
  },
});

export const LedgerEntrySchema = new EntitySchema<LedgerEntryRecord>({
  name: 'LedgerEntryRecord',
  tableName: 'wallet_ledger_entries',
  properties: {
    id: { type: 'uuid', primary: true },
    walletId: { type: 'uuid' },
    currency: text(),
    transactionId: { type: 'uuid' },
    direction: text(),
    amount: money(),
    balanceBefore: money(),
    balanceAfter: money(),
    walletVersion: { type: new BigIntType('number') },
    createdAt: timestamp(),
  },
});

export const InboxMessageSchema = new EntitySchema<InboxMessageRecord>({
  name: 'InboxMessageRecord',
  tableName: 'inbox_messages',
  properties: {
    consumerName: { type: 'text', primary: true },
    messageId: { type: 'text', primary: true },
    payloadHash: text(),
    receivedAt: timestamp(),
    processedAt: nullableTimestamp(),
  },
});

export const OutboxMessageSchema = new EntitySchema<OutboxMessageRecord>({
  name: 'OutboxMessageRecord',
  tableName: 'outbox_messages',
  properties: {
    id: { type: 'uuid', primary: true },
    // Identity column: assigned by PostgreSQL, never written by the ORM.
    seq: { type: new BigIntType('number'), generated: 'always as identity' },
    aggregateId: { type: 'uuid' },
    eventType: text(),
    payload: { type: 'json', columnType: 'jsonb' },
    occurredAt: timestamp(),
    attempts: { type: 'integer' },
    nextAttemptAt: timestamp(),
    publishedAt: nullableTimestamp(),
    lastError: nullableText(),
  },
});

export const ENTITY_SCHEMAS = [
  WalletSchema,
  WagerTransactionSchema,
  LedgerEntrySchema,
  InboxMessageSchema,
  OutboxMessageSchema,
];
