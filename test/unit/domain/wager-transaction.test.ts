import { describe, expect, it } from 'bun:test';
import { DomainValidationError, InvariantViolationError } from '../../../src/domain/shared/domain-error';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import {
  InvalidTransactionStateError,
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry';
import { aTransaction, brl, T0, WALLET_ID, PLAYER_ID } from '../../support/builders';

const later = new Date(T0.getTime() + 5_000);

describe('WagerTransaction', () => {
  describe('create', () => {
    it('is born PENDING with no outcome', () => {
      const tx = aTransaction(Kind.Bet, '25.00');
      expect(tx.status).toBe(Status.Pending);
      expect(tx.isTerminal()).toBe(false);
      expect(tx.failureCode).toBeUndefined();
      expect(tx.processedAt).toBeUndefined();
      expect(tx.referenceAttempts).toBe(0);
    });

    it.each([Kind.Refund, Kind.Rollback])('%s requires referenceExternalTransactionId', (kind) => {
      expect(() => aTransaction(kind, '1.00')).toThrow(DomainValidationError);
      try {
        aTransaction(kind, '1.00');
      } catch (error) {
        expect((error as DomainValidationError).code).toBe('REFERENCE_REQUIRED');
      }
    });

    it('BET cannot reference another transaction', () => {
      expect(() => aTransaction(Kind.Bet, '1.00', { referenceExternalTransactionId: 'other' })).toThrow(
        DomainValidationError,
      );
    });

    it.each([Kind.Win, Kind.Loss])('%s may optionally reference its BET', (kind) => {
      expect(aTransaction(kind, '1.00').hasReference()).toBe(false);
      expect(aTransaction(kind, '1.00', { referenceExternalTransactionId: 'bet-1' }).hasReference()).toBe(true);
    });

    it('rejects a self reference', () => {
      expect(() =>
        aTransaction(Kind.Rollback, '1.00', { externalTransactionId: 'same', referenceExternalTransactionId: 'same' }),
      ).toThrow(DomainValidationError);
    });

    it('OPENING cannot be submitted', () => {
      expect(() => aTransaction(Kind.Opening, '1.00')).toThrow(DomainValidationError);
    });

    it.each([Kind.Bet, Kind.Win, Kind.Refund, Kind.Rollback])('%s needs a positive amount', (kind) => {
      const reference = kind === Kind.Refund || kind === Kind.Rollback ? { referenceExternalTransactionId: 'r' } : {};
      expect(() => aTransaction(kind, '0.00', reference)).toThrow(DomainValidationError);
    });

    it('LOSS may carry a zero amount', () => {
      expect(aTransaction(Kind.Loss, '0.00').money.isZero()).toBe(true);
    });

    it('rejects a negative amount', () => {
      expect(() => aTransaction(Kind.Loss, '0.00', { money: brl('0.00').subtract(brl('1.00')) })).toThrow(
        DomainValidationError,
      );
    });

    it('creates the internal OPENING credit', () => {
      const opening = WagerTransaction.createOpening({
        id: 'tx-opening',
        walletId: WALLET_ID,
        playerId: PLAYER_ID,
        money: brl('10.00'),
        payloadHash: 'h',
        createdAt: T0,
      });
      expect(opening.kind).toBe(Kind.Opening);
      expect(opening.providerId).toBe('_internal');
      expect(opening.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
      expect(() =>
        WagerTransaction.createOpening({
          id: 'x',
          walletId: WALLET_ID,
          playerId: PLAYER_ID,
          money: brl('0.00'),
          payloadHash: 'h',
          createdAt: T0,
        }),
      ).toThrow(InvariantViolationError);
    });
  });

  describe('transitions', () => {
    it('PENDING -> PROCESSED records the outcome', () => {
      const tx = aTransaction(Kind.Bet, '10.00');
      tx.markProcessed(undefined, later, brl('90.00'));
      expect(tx.status).toBe(Status.Processed);
      expect(tx.processedAt).toEqual(later);
      expect(tx.balanceAfter?.amount).toBe('90.00');
      expect(tx.isTerminal()).toBe(true);
    });

    it('PENDING -> PENDING_REFERENCE -> PENDING_REFERENCE -> PROCESSED', () => {
      const tx = aTransaction(Kind.Rollback, '10.00', { referenceExternalTransactionId: 'bet-1' });
      tx.markPendingReference(T0, later);
      tx.markPendingReference(later, new Date(later.getTime() + 1_000));
      expect(tx.status).toBe(Status.PendingReference);
      expect(tx.referenceAttempts).toBe(2);
      tx.markProcessed('tx-bet-1', later, brl('100.00'));
      expect(tx.status).toBe(Status.Processed);
      expect(tx.referenceTransactionId).toBe('tx-bet-1');
      expect(tx.nextReferenceAttemptAt).toBeUndefined();
    });

    it('a referencing transaction must be settled against its reference', () => {
      const tx = aTransaction(Kind.Refund, '10.00', { referenceExternalTransactionId: 'bet-1' });
      expect(() => tx.markProcessed(undefined, later, brl('1.00'))).toThrow(InvariantViolationError);
    });

    it('only transactions with a reference can wait for one', () => {
      expect(() => aTransaction(Kind.Bet, '1.00').markPendingReference(T0, later)).toThrow(InvariantViolationError);
    });

    it.each([
      ['PROCESSED', (tx: WagerTransaction) => tx.markProcessed(undefined, later, brl('1.00'))],
      ['REJECTED', (tx: WagerTransaction) => tx.reject(FailureCode.InsufficientFunds, later)],
      ['FAILED', (tx: WagerTransaction) => tx.fail(FailureCode.ProcessingFailed, later)],
    ])('%s is terminal: every further transition throws', (_status, terminate) => {
      const tx = aTransaction(Kind.Win, '10.00', { referenceExternalTransactionId: 'bet-1' });
      if (_status === 'PROCESSED') {
        tx.markProcessed('ref', later, brl('1.00'));
      } else {
        terminate(tx);
      }
      expect(tx.isTerminal()).toBe(true);
      expect(() => tx.markProcessed('ref', later, brl('1.00'))).toThrow(InvalidTransactionStateError);
      expect(() => tx.markPendingReference(later, later)).toThrow(InvalidTransactionStateError);
      expect(() => tx.reject(FailureCode.InsufficientFunds, later)).toThrow(InvalidTransactionStateError);
      expect(() => tx.fail(FailureCode.ProcessingFailed, later)).toThrow(InvalidTransactionStateError);
    });

    it('rehydrate does not re-validate transitions', () => {
      const tx = aTransaction(Kind.Bet, '10.00');
      const rehydrated = WagerTransaction.rehydrate({
        ...tx,
        money: tx.money,
        status: Status.Rejected,
        failureCode: FailureCode.InsufficientFunds,
        referenceAttempts: 0,
        updatedAt: later,
      });
      expect(rehydrated.status).toBe(Status.Rejected);
      expect(rehydrated.failureCode).toBe(FailureCode.InsufficientFunds);
    });
  });

  describe('domain queries', () => {
    it('LOSS does not affect the balance', () => {
      expect(aTransaction(Kind.Loss, '0.00').affectsBalance()).toBe(false);
      expect(() => aTransaction(Kind.Loss, '0.00').ledgerDirectionFor()).toThrow(InvariantViolationError);
    });

    it.each([
      [Kind.Bet, LedgerDirection.Debit],
      [Kind.Win, LedgerDirection.Credit],
    ])('%s moves the balance as %s', (kind, direction) => {
      expect(aTransaction(kind, '1.00').ledgerDirectionFor()).toBe(direction);
    });

    it('REFUND credits', () => {
      const refund = aTransaction(Kind.Refund, '1.00', { referenceExternalTransactionId: 'b' });
      expect(refund.ledgerDirectionFor(aTransaction(Kind.Bet, '1.00'))).toBe(LedgerDirection.Credit);
    });

    it.each([
      [Kind.Bet, LedgerDirection.Credit],
      [Kind.Win, LedgerDirection.Debit],
      [Kind.Refund, LedgerDirection.Debit],
    ])('ROLLBACK of %s is the inverse movement (%s)', (referenceKind, expected) => {
      const rollback = aTransaction(Kind.Rollback, '1.00', { referenceExternalTransactionId: 'r' });
      const reference = aTransaction(
        referenceKind,
        '1.00',
        referenceKind === Kind.Refund ? { referenceExternalTransactionId: 'b' } : {},
      );
      expect(rollback.ledgerDirectionFor(reference)).toBe(expected);
    });

    it('ROLLBACK cannot reverse a LOSS or another ROLLBACK', () => {
      const rollback = aTransaction(Kind.Rollback, '1.00', { referenceExternalTransactionId: 'r' });
      expect(() => rollback.ledgerDirectionFor(aTransaction(Kind.Loss, '0.00'))).toThrow(InvariantViolationError);
      expect(rollback.acceptsReferenceKind(Kind.Rollback)).toBe(false);
      expect(rollback.acceptsReferenceKind(Kind.Opening)).toBe(false);
    });

    it('REFUND only accepts a BET reference', () => {
      const refund = aTransaction(Kind.Refund, '1.00', { referenceExternalTransactionId: 'r' });
      expect(refund.acceptsReferenceKind(Kind.Bet)).toBe(true);
      expect(refund.acceptsReferenceKind(Kind.Win)).toBe(false);
      expect(refund.requiresReference()).toBe(true);
    });

    it('matches payloads by hash', () => {
      const tx = aTransaction(Kind.Bet, '1.00', { payloadHash: 'abc' });
      expect(tx.matchesPayload('abc')).toBe(true);
      expect(tx.matchesPayload('abd')).toBe(false);
    });
  });
});
