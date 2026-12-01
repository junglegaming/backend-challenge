import { describe, expect, it } from 'bun:test';
import { CurrencyMismatchError, Money } from '../../../src/domain/money/money';
import { InvariantViolationError } from '../../../src/domain/shared/domain-error';
import { BalanceLimitExceededError, InsufficientFundsError, Wallet } from '../../../src/domain/wallet/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../../src/domain/wallet/wallet-ledger-entry';
import { brl, nextId, openWallet, PLAYER_ID, T0, usd, WALLET_ID } from '../../support/builders';

const later = new Date(T0.getTime() + 1_000);

function movement(amount: Money) {
  return { entryId: nextId('entry'), transactionId: nextId('tx'), money: amount, at: later };
}

function reconstructFromLedger(currency: string, entries: readonly WalletLedgerEntry[]): Money {
  return entries.reduce((balance, entry) => balance.add(entry.signedAmount()), Money.zero(currency));
}

describe('Wallet', () => {
  describe('open', () => {
    it('opens with version 1 and an OPENING credit for a positive balance', () => {
      const wallet = Wallet.open({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        initialBalance: brl('1000.00'),
        openedAt: T0,
        opening: { entryId: 'entry-1', transactionId: 'opening-1' },
      });

      expect(wallet.version).toBe(1);
      expect(wallet.balance.amount).toBe('1000.00');
      const entries = wallet.pullUncommittedEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        direction: LedgerDirection.Credit,
        transactionId: 'opening-1',
        walletVersion: 1,
      });
      expect(entries[0]?.balanceBefore.amount).toBe('0.00');
      expect(entries[0]?.balanceAfter.amount).toBe('1000.00');
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
    });

    it('opens with a zero balance and no ledger entry', () => {
      const wallet = Wallet.open({ id: WALLET_ID, playerId: PLAYER_ID, initialBalance: brl('0.00'), openedAt: T0 });
      expect(wallet.balance.isZero()).toBe(true);
      expect(wallet.version).toBe(1);
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
    });

    it('requires the OPENING movement when funded', () => {
      expect(() =>
        Wallet.open({ id: WALLET_ID, playerId: PLAYER_ID, initialBalance: brl('1.00'), openedAt: T0 }),
      ).toThrow(InvariantViolationError);
    });

    it('takes its currency from the initial balance', () => {
      expect(openWallet('5.00', { currency: 'USD' }).currency).toBe('USD');
    });
  });

  describe('debit and credit', () => {
    it('debits, records one entry and increments the version once', () => {
      const wallet = openWallet('100.00');
      const entry = wallet.debit(movement(brl('80.00')));

      expect(wallet.balance.amount).toBe('20.00');
      expect(wallet.version).toBe(2);
      expect(wallet.updatedAt).toEqual(later);
      expect(entry).toMatchObject({ direction: LedgerDirection.Debit, walletVersion: 2 });
      expect(entry.balanceBefore.amount).toBe('100.00');
      expect(entry.balanceAfter.amount).toBe('20.00');
    });

    it('credits, records one entry and increments the version once', () => {
      const wallet = openWallet('100.00');
      const entry = wallet.credit(movement(brl('0.01')));
      expect(wallet.balance.amount).toBe('100.01');
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Credit);
    });

    it('allows debiting the whole balance down to zero', () => {
      const wallet = openWallet('80.00');
      wallet.debit(movement(brl('80.00')));
      expect(wallet.balance.isZero()).toBe(true);
    });

    it('never goes negative', () => {
      const wallet = openWallet('100.00');
      expect(wallet.canDebit(brl('100.01'))).toBe(false);
      expect(() => wallet.debit(movement(brl('100.01')))).toThrow(InsufficientFundsError);
      expect(wallet.balance.amount).toBe('100.00');
      expect(wallet.version).toBe(1);
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
    });

    it('rejects operations in another currency', () => {
      const wallet = openWallet('100.00');
      expect(() => wallet.debit(movement(usd('1.00')))).toThrow(CurrencyMismatchError);
      expect(() => wallet.credit(movement(usd('1.00')))).toThrow(CurrencyMismatchError);
      expect(wallet.balance.amount).toBe('100.00');
    });

    it('rejects movements of zero', () => {
      const wallet = openWallet('100.00');
      expect(() => wallet.credit(movement(brl('0.00')))).toThrow(InvariantViolationError);
      expect(wallet.version).toBe(1);
    });

    it('refuses credits beyond the storage limit', () => {
      const wallet = openWallet('999999999999999999.00');
      expect(() => wallet.credit(movement(brl('1.00')))).toThrow(BalanceLimitExceededError);
    });

    it('keeps balance and ledger consistent across many movements', () => {
      const wallet = Wallet.open({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        initialBalance: brl('50.00'),
        openedAt: T0,
        opening: { entryId: 'e0', transactionId: 'opening' },
      });
      wallet.debit(movement(brl('20.00')));
      wallet.credit(movement(brl('35.55')));
      wallet.debit(movement(brl('65.55')));
      wallet.credit(movement(brl('0.10')));

      const entries = wallet.pullUncommittedEntries();
      expect(entries.map((entry) => entry.walletVersion)).toEqual([1, 2, 3, 4, 5]);
      expect(wallet.version).toBe(5);
      expect(reconstructFromLedger('BRL', entries).equals(wallet.balance)).toBe(true);
      for (let index = 1; index < entries.length; index += 1) {
        expect(entries[index]?.balanceBefore.equals(entries[index - 1]!.balanceAfter)).toBe(true);
      }
    });
  });

  describe('rehydrate', () => {
    it('restores persisted state without re-validating it', () => {
      const wallet = Wallet.rehydrate({
        id: WALLET_ID,
        playerId: PLAYER_ID,
        currency: 'BRL',
        balance: brl('12.34'),
        version: 42,
        createdAt: T0,
        updatedAt: later,
      });
      expect(wallet.version).toBe(42);
      expect(wallet.balance.amount).toBe('12.34');
      expect(wallet.pullUncommittedEntries()).toHaveLength(0);
      expect(wallet.toState()).toMatchObject({ id: WALLET_ID, version: 42, currency: 'BRL' });
    });
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    id: 'entry',
    walletId: WALLET_ID,
    transactionId: 'tx',
    walletVersion: 2,
    createdAt: T0,
  };

  it('validates the arithmetic on create', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Debit,
      money: brl('30.00'),
      balanceBefore: brl('100.00'),
      balanceAfter: brl('70.00'),
    });
    expect(entry.isBalanced()).toBe(true);
    expect(entry.signedAmount().amount).toBe('-30.00');
  });

  it.each([
    ['wrong result', LedgerDirection.Debit, '30.00', '100.00', '80.00'],
    ['credit computed as debit', LedgerDirection.Credit, '30.00', '100.00', '70.00'],
    ['negative balance', LedgerDirection.Debit, '30.00', '10.00', '0.00'],
    ['zero amount', LedgerDirection.Credit, '0.00', '10.00', '10.00'],
  ])('rejects an unbalanced entry (%s)', (_case, direction, money, before, after) => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction,
        money: brl(money),
        balanceBefore: brl(before),
        balanceAfter: brl(after),
      }),
    ).toThrow(InvariantViolationError);
  });

  it('rejects mixed currencies', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: usd('1.00'),
        balanceBefore: brl('1.00'),
        balanceAfter: brl('2.00'),
      }),
    ).toThrow();
  });

  it('is structurally immutable', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Credit,
      money: brl('1.00'),
      balanceBefore: brl('1.00'),
      balanceAfter: brl('2.00'),
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { walletVersion: number }).walletVersion = 3;
    }).toThrow(TypeError);
  });
});
