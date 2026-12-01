import { describe, expect, it } from 'bun:test';
import { FailureCode } from '../../../src/domain/wagering/failure-code';
import { WagerTransactionKind as Kind, WagerTransactionStatus as Status } from '../../../src/domain/wagering/wager-transaction';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry';
import {
  aTransaction,
  openWallet,
  PLAYER_ID,
  processedBet,
  settle,
  T0,
  usd,
} from '../../support/builders';

describe('WagerSettlementService', () => {
  describe('BET', () => {
    it('debits the wallet and produces one DEBIT entry', () => {
      const wallet = openWallet('100.00');
      const bet = aTransaction(Kind.Bet, '25.00');

      const outcome = settle(bet, wallet);

      expect(outcome.type).toBe('PROCESSED');
      expect(bet.status).toBe(Status.Processed);
      expect(bet.balanceAfter?.amount).toBe('75.00');
      expect(wallet.balance.amount).toBe('75.00');
      expect(wallet.version).toBe(2);
      const entries = wallet.pullUncommittedEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.direction).toBe(LedgerDirection.Debit);
      expect(entries[0]?.transactionId).toBe(bet.id);
    });

    it('is rejected with INSUFFICIENT_FUNDS and leaves no trace on the wallet', () => {
      const wallet = openWallet('100.00');
      const bet = aTransaction(Kind.Bet, '100.01');

      const outcome = settle(bet, wallet);

      expect(outcome).toEqual({ type: 'REJECTED', code: FailureCode.InsufficientFunds });
      expect(bet.status).toBe(Status.Rejected);
      expect(bet.balanceAfter?.amount).toBe('100.00');
      expect(wallet.balance.amount).toBe('100.00');
      expect(wallet.version).toBe(1);
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
    });

    it('section 8 scenario, sequentially: 100.00 and two bets of 80.00', () => {
      const wallet = openWallet('100.00');
      const first = aTransaction(Kind.Bet, '80.00');
      const second = aTransaction(Kind.Bet, '80.00');

      expect(settle(first, wallet).type).toBe('PROCESSED');
      expect(settle(second, wallet)).toEqual({ type: 'REJECTED', code: FailureCode.InsufficientFunds });
      expect(wallet.balance.amount).toBe('20.00');
      expect(wallet.pullUncommittedEntries()).toHaveLength(1);
    });
  });

  describe('WIN', () => {
    it('credits without a reference', () => {
      const wallet = openWallet('10.00');
      const win = aTransaction(Kind.Win, '50.00');
      expect(settle(win, wallet).type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('60.00');
      expect(win.referenceTransactionId).toBeUndefined();
    });

    it('credits against the BET of the same round', () => {
      const wallet = openWallet('10.00');
      const bet = processedBet(wallet, '10.00');
      const win = aTransaction(Kind.Win, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });

      expect(settle(win, wallet, { reference: bet }).type).toBe('PROCESSED');
      expect(win.referenceTransactionId).toBe(bet.id);
      expect(wallet.balance.amount).toBe('30.00');
    });

    it('cannot reference a BET of another round', () => {
      const wallet = openWallet('10.00');
      const bet = processedBet(wallet, '10.00', { roundId: 'round-A' });
      const win = aTransaction(Kind.Win, '30.00', {
        roundId: 'round-B',
        referenceExternalTransactionId: bet.externalTransactionId,
      });
      expect(settle(win, wallet, { reference: bet })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceScopeMismatch,
      });
    });
  });

  describe('LOSS', () => {
    it('is processed without moving the balance or producing ledger entries', () => {
      const wallet = openWallet('10.00');
      const bet = processedBet(wallet, '10.00');
      wallet.pullUncommittedEntries();
      const loss = aTransaction(Kind.Loss, '0.00', { referenceExternalTransactionId: bet.externalTransactionId });

      expect(settle(loss, wallet, { reference: bet })).toEqual({ type: 'PROCESSED', entry: undefined });
      expect(loss.status).toBe(Status.Processed);
      expect(loss.balanceAfter?.amount).toBe('0.00');
      expect(wallet.version).toBe(2);
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
    });
  });

  describe('REFUND', () => {
    it('credits back a processed BET', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '40.00');
      const refund = aTransaction(Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });

      const outcome = settle(refund, wallet, { reference: bet });

      expect(outcome.type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('100.00');
      expect(refund.referenceTransactionId).toBe(bet.id);
    });

    it('only references a BET', () => {
      const wallet = openWallet('100.00');
      const win = aTransaction(Kind.Win, '5.00');
      settle(win, wallet);
      const refund = aTransaction(Kind.Refund, '5.00', { referenceExternalTransactionId: win.externalTransactionId });
      expect(settle(refund, wallet, { reference: win })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceKindNotAllowed,
      });
    });

    it('must match the referenced amount (no partial refunds)', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '40.00');
      const refund = aTransaction(Kind.Refund, '39.99', { referenceExternalTransactionId: bet.externalTransactionId });
      expect(settle(refund, wallet, { reference: bet })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceAmountMismatch,
      });
    });

    it('happens only once', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '40.00');
      const refund = aTransaction(Kind.Refund, '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
      expect(settle(refund, wallet, { reference: bet, alreadyReversed: true })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceAlreadyReversed,
      });
      expect(wallet.balance.amount).toBe('60.00');
    });

    it('cannot reverse a rejected BET', () => {
      const wallet = openWallet('10.00');
      const bet = aTransaction(Kind.Bet, '50.00');
      settle(bet, wallet);
      expect(bet.status).toBe(Status.Rejected);
      const refund = aTransaction(Kind.Refund, '50.00', { referenceExternalTransactionId: bet.externalTransactionId });
      expect(settle(refund, wallet, { reference: bet })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceNotProcessed,
      });
    });
  });

  describe('ROLLBACK', () => {
    it('of a BET credits the stake back', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '30.00');
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });

      expect(settle(rollback, wallet, { reference: bet }).type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('100.00');
    });

    it('of a WIN debits the prize', () => {
      const wallet = openWallet('0.00');
      const win = aTransaction(Kind.Win, '30.00');
      settle(win, wallet);
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: win.externalTransactionId });

      expect(settle(rollback, wallet, { reference: win }).type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('0.00');
      const entries = wallet.pullUncommittedEntries();
      expect(entries.at(-1)?.direction).toBe(LedgerDirection.Debit);
    });

    it('of a REFUND debits the refunded amount', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '30.00');
      const refund = aTransaction(Kind.Refund, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
      settle(refund, wallet, { reference: bet });
      const rollback = aTransaction(Kind.Rollback, '30.00', {
        referenceExternalTransactionId: refund.externalTransactionId,
      });

      expect(settle(rollback, wallet, { reference: refund }).type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('70.00');
    });

    it('that would make the balance negative is rejected with its own code', () => {
      const wallet = openWallet('0.00');
      const win = aTransaction(Kind.Win, '30.00');
      settle(win, wallet);
      const bet = aTransaction(Kind.Bet, '25.00');
      settle(bet, wallet);
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: win.externalTransactionId });

      expect(settle(rollback, wallet, { reference: win })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReversalInsufficientFunds,
      });
      expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
      expect(wallet.balance.amount).toBe('5.00');
    });

    it('cannot reverse a LOSS', () => {
      const wallet = openWallet('10.00');
      const loss = aTransaction(Kind.Loss, '0.00');
      settle(loss, wallet);
      const rollback = aTransaction(Kind.Rollback, '1.00', { referenceExternalTransactionId: loss.externalTransactionId });
      expect(settle(rollback, wallet, { reference: loss })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceKindNotAllowed,
      });
    });

    it('happens only once', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '30.00');
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: bet.externalTransactionId });
      expect(settle(rollback, wallet, { reference: bet, alreadyReversed: true })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceAlreadyReversed,
      });
    });

    it('must stay within the same player, wallet, currency and round', () => {
      const wallet = openWallet('100.00');
      const bet = processedBet(wallet, '30.00', { roundId: 'round-X' });
      const rollback = aTransaction(Kind.Rollback, '30.00', {
        roundId: 'round-Y',
        referenceExternalTransactionId: bet.externalTransactionId,
      });
      expect(settle(rollback, wallet, { reference: bet })).toEqual({
        type: 'REJECTED',
        code: FailureCode.ReferenceScopeMismatch,
      });
    });
  });

  describe('out-of-order references', () => {
    it('waits for a missing reference with exponential backoff', () => {
      const wallet = openWallet('100.00');
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: 'bet-not-yet' });

      expect(settle(rollback, wallet, { at: T0 })).toEqual({ type: 'PENDING_REFERENCE' });
      expect(rollback.status).toBe(Status.PendingReference);
      expect(rollback.referenceAttempts).toBe(1);
      expect(rollback.nextReferenceAttemptAt?.getTime()).toBe(T0.getTime() + 1_000);

      const second = new Date(T0.getTime() + 1_000);
      expect(settle(rollback, wallet, { at: second }).type).toBe('PENDING_REFERENCE');
      expect(rollback.nextReferenceAttemptAt?.getTime()).toBe(second.getTime() + 2_000);
      expect(wallet.balance.amount).toBe('100.00');
    });

    it('gives up with REFERENCE_NOT_FOUND after the configured attempts', () => {
      const wallet = openWallet('100.00');
      const refund = aTransaction(Kind.Refund, '30.00', { referenceExternalTransactionId: 'never-arrives' });
      settle(refund, wallet);
      settle(refund, wallet);
      expect(settle(refund, wallet)).toEqual({ type: 'REJECTED', code: FailureCode.ReferenceNotFound });
      expect(refund.status).toBe(Status.Rejected);
    });

    it('settles once the reference arrives', () => {
      const wallet = openWallet('100.00');
      const rollback = aTransaction(Kind.Rollback, '30.00', { referenceExternalTransactionId: 'bet-late' });
      settle(rollback, wallet);
      const bet = processedBet(wallet, '30.00', { externalTransactionId: 'bet-late' });

      expect(settle(rollback, wallet, { reference: bet }).type).toBe('PROCESSED');
      expect(wallet.balance.amount).toBe('100.00');
    });

    it('keeps waiting while the reference itself is pending', () => {
      const wallet = openWallet('100.00');
      const refund = aTransaction(Kind.Refund, '30.00', { referenceExternalTransactionId: 'bet-x' });
      settle(refund, wallet);
      const rollback = aTransaction(Kind.Rollback, '30.00', {
        referenceExternalTransactionId: refund.externalTransactionId,
      });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(settle(rollback, wallet, { reference: refund }).type).toBe('PENDING_REFERENCE');
      }
    });
  });

  describe('wallet checks', () => {
    it('rejects a currency that differs from the wallet', () => {
      const wallet = openWallet('100.00');
      const bet = aTransaction(Kind.Bet, '1.00', { money: usd('1.00') });
      expect(settle(bet, wallet)).toEqual({ type: 'REJECTED', code: FailureCode.CurrencyMismatch });
      expect(wallet.balance.amount).toBe('100.00');
    });

    it('rejects a player that does not own the wallet', () => {
      const wallet = openWallet('100.00', { playerId: PLAYER_ID });
      const bet = aTransaction(Kind.Bet, '1.00', { playerId: '0192f28f-0000-7000-8000-000000000000' });
      expect(settle(bet, wallet)).toEqual({ type: 'REJECTED', code: FailureCode.WalletPlayerMismatch });
    });

    it('refuses to settle against another wallet (programming error)', () => {
      const wallet = openWallet('100.00', { id: 'another-wallet' });
      expect(() => settle(aTransaction(Kind.Bet, '1.00'), wallet)).toThrow();
    });
  });
});
