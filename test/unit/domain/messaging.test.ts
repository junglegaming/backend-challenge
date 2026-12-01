import { describe, expect, it } from 'bun:test';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../../src/domain/messaging/events';
import { InboxMessage } from '../../../src/domain/messaging/inbox-message';
import { OutboxMessage } from '../../../src/domain/messaging/outbox-message';
import { InvariantViolationError } from '../../../src/domain/shared/domain-error';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry';
import { RetryPolicy } from '../../../src/domain/shared/retry-policy';
import { WagerTransactionKind as Kind } from '../../../src/domain/wagering/wager-transaction';
import { aTransaction, openWallet, settle, T0 } from '../../support/builders';

const ctx = (eventId: string) => ({ eventId, correlationId: 'corr-1', causationId: 'msg-1', occurredAt: T0 });

describe('Integration events', () => {
  it('serializes the envelope with type and version pinned by the class', () => {
    const wallet = openWallet('100.00');
    const bet = aTransaction(Kind.Bet, '25.00');
    const outcome = settle(bet, wallet);
    if (outcome.type !== 'PROCESSED' || outcome.entry === undefined) {
      throw new Error('expected a processed bet');
    }

    const event = WalletBalanceChanged.from(wallet, outcome.entry, ctx('evt-1'));
    expect(event.toJSON()).toEqual({
      eventId: 'evt-1',
      eventType: 'WalletBalanceChanged',
      aggregateId: wallet.id,
      correlationId: 'corr-1',
      causationId: 'msg-1',
      occurredAt: '2026-07-29T15:00:00.000Z',
      version: 1,
      data: {
        walletId: wallet.id,
        transactionId: bet.id,
        direction: LedgerDirection.Debit,
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '75.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
    expect(Object.isFrozen(event.data)).toBe(true);
  });

  it('carries MoneyProps, never Money instances', () => {
    const wallet = openWallet('100.00');
    const bet = aTransaction(Kind.Bet, '25.00');
    settle(bet, wallet);
    const json = JSON.parse(JSON.stringify(WagerTransactionProcessed.from(bet, wallet, ctx('evt-2'))));
    expect(json.data.money).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(json.data.balanceAfter).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(json.data.walletVersion).toBe(2);
  });

  it('refuses to describe a transaction in the wrong state', () => {
    const wallet = openWallet('100.00');
    const pending = aTransaction(Kind.Bet, '1.00');
    expect(() => WagerTransactionProcessed.from(pending, wallet, ctx('e'))).toThrow(InvariantViolationError);
    expect(() => WagerTransactionRejected.from(pending, ctx('e'))).toThrow(InvariantViolationError);
    expect(() => WagerTransactionPendingReference.from(pending, ctx('e'))).toThrow(InvariantViolationError);
  });

  it('omits causationId when absent', () => {
    const wallet = openWallet('100.00');
    const bet = aTransaction(Kind.Bet, '500.00');
    settle(bet, wallet);
    const envelope = WagerTransactionRejected.from(bet, { eventId: 'e', correlationId: 'c', occurredAt: T0 }).toJSON();
    expect('causationId' in envelope).toBe(false);
    expect(envelope.data.failureCode).toBe(FailureCode.InsufficientFunds);
  });
});

describe('OutboxMessage', () => {
  function message() {
    const wallet = openWallet('100.00');
    const bet = aTransaction(Kind.Bet, '25.00');
    settle(bet, wallet);
    return OutboxMessage.enqueue(WagerTransactionProcessed.from(bet, wallet, ctx('evt-9')));
  }

  it('stores the serialized envelope, keyed by the event id', () => {
    const outbox = message();
    expect(outbox.id).toBe('evt-9');
    expect(outbox.eventType).toBe('WagerTransactionProcessed');
    expect(outbox.payload['eventType']).toBe('WagerTransactionProcessed');
    expect(outbox.isPending()).toBe(true);
    expect(outbox.isDue(T0)).toBe(true);
  });

  it('backs off exponentially and never gives up', () => {
    const outbox = message();
    const policy = RetryPolicy.exponential({ baseDelayMs: 1_000, maxDelayMs: 4_000 });
    outbox.scheduleRetry(T0, 'broker down', policy);
    expect(outbox.attempts).toBe(1);
    expect(outbox.nextAttemptAt?.getTime()).toBe(T0.getTime() + 1_000);
    expect(outbox.isDue(T0)).toBe(false);
    expect(outbox.isDue(new Date(T0.getTime() + 1_000))).toBe(true);
    outbox.scheduleRetry(T0, 'x', policy);
    outbox.scheduleRetry(T0, 'x', policy);
    outbox.scheduleRetry(T0, 'x', policy);
    expect(outbox.attempts).toBe(4);
    expect(outbox.nextAttemptAt?.getTime()).toBe(T0.getTime() + 4_000);
    expect(outbox.lastError).toBe('x');
  });

  it('is published once', () => {
    const outbox = message();
    outbox.markPublished(T0);
    expect(outbox.isPending()).toBe(false);
    expect(outbox.isDue(T0)).toBe(false);
    expect(() => outbox.markPublished(T0)).toThrow(InvariantViolationError);
    expect(() => outbox.scheduleRetry(T0)).toThrow(InvariantViolationError);
  });
});

describe('InboxMessage', () => {
  it('tracks processing and payload identity', () => {
    const inbox = InboxMessage.receive({ messageId: 'm1', consumerName: 'c', payloadHash: 'h', receivedAt: T0 });
    expect(inbox.isProcessed()).toBe(false);
    inbox.markProcessed(T0);
    expect(inbox.isProcessed()).toBe(true);
    expect(inbox.matchesPayload('h')).toBe(true);
    expect(inbox.matchesPayload('other')).toBe(false);
    expect(() => inbox.markProcessed(T0)).toThrow(InvariantViolationError);
  });

  it('requires identifiers', () => {
    expect(() => InboxMessage.receive({ messageId: ' ', consumerName: 'c', payloadHash: 'h', receivedAt: T0 })).toThrow(
      InvariantViolationError,
    );
  });
});

describe('RetryPolicy', () => {
  it('caps the exponential delay and reports exhaustion', () => {
    const policy = RetryPolicy.exponential({ baseDelayMs: 500, maxDelayMs: 60_000, maxAttempts: 12 });
    expect([1, 2, 3, 4].map((attempt) => policy.delayFor(attempt))).toEqual([500, 1_000, 2_000, 4_000]);
    expect(policy.delayFor(20)).toBe(60_000);
    expect(policy.isExhausted(11)).toBe(false);
    expect(policy.isExhausted(12)).toBe(true);
    expect(policy.totalWindowMs()).toBe(500 + 1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 32_000 + 60_000 * 4);
  });

  it('rejects nonsensical configurations', () => {
    expect(() => RetryPolicy.exponential({ baseDelayMs: 0, maxDelayMs: 1 })).toThrow(InvariantViolationError);
    expect(() => RetryPolicy.exponential({ baseDelayMs: 10, maxDelayMs: 1 })).toThrow(InvariantViolationError);
  });
});
