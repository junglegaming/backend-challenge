import { describe, expect, it } from 'bun:test';
import { CurrencyMismatchError, InvalidMoneyError, Money } from '../../../src/domain/money/money';
import { brl, usd } from '../../support/builders';

describe('Money', () => {
  describe('parsing (input contract)', () => {
    it.each([
      ['25.00', '25.00'],
      ['25.5', '25.50'],
      ['25', '25.00'],
      ['0', '0.00'],
      ['0.01', '0.01'],
      ['0.1', '0.10'],
      ['999999999999999999.99', '999999999999999999.99'],
    ])('accepts %p and serializes it with a fixed scale of 2 (%p)', (input, expected) => {
      expect(Money.from({ amount: input, currency: 'BRL' }).amount).toBe(expected);
    });

    it.each([
      ['NaN'],
      ['Infinity'],
      ['-Infinity'],
      ['1e3'],
      ['1E-2'],
      [''],
      [' '],
      [' 1.00'],
      ['1.00 '],
      ['-1.00'],
      ['+1.00'],
      ['1.234'],
      ['0.001'],
      ['01.00'],
      ['00'],
      ['.50'],
      ['1.'],
      ['1,00'],
      ['1_000.00'],
      ['0x10'],
      ['١٢'],
      ['1000000000000000000.00'],
    ])('rejects %p', (input) => {
      expect(() => Money.from({ amount: input, currency: 'BRL' })).toThrow(InvalidMoneyError);
    });

    it('rejects non-string amounts instead of parsing floats', () => {
      expect(() => Money.from({ amount: 25 as unknown as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
      expect(() => Money.from({ amount: null as unknown as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
      expect(() => Money.from(null as unknown as { amount: string; currency: string })).toThrow(InvalidMoneyError);
    });

    it.each([['brl'], ['BR'], ['BRLL'], [''], ['R$'], ['12A']])('rejects currency %p', (currency) => {
      expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
    });
  });

  describe('arithmetic', () => {
    it('is exact where binary floating point is not', () => {
      expect(brl('0.10').add(brl('0.20')).amount).toBe('0.30');
      expect(brl('1.10').add(brl('2.20')).amount).toBe('3.30');
      expect(brl('100.00').subtract(brl('99.99')).amount).toBe('0.01');
    });

    it('never rounds: precision beyond the scale is rejected at the edge', () => {
      expect(() => brl('10.005')).toThrow(InvalidMoneyError);
      expect(() => brl('1.999')).toThrow(InvalidMoneyError);
    });

    it('keeps exact values beyond Number.MAX_SAFE_INTEGER', () => {
      const big = brl('90071992547409930.01');
      expect(big.add(brl('0.01')).amount).toBe('90071992547409930.02');
      expect(big.subtract(brl('90071992547409930.00')).amount).toBe('0.01');
    });

    it('supports negative intermediate values (differences, reversals)', () => {
      const difference = brl('10.00').subtract(brl('12.50'));
      expect(difference.amount).toBe('-2.50');
      expect(difference.isNegative()).toBe(true);
      expect(difference.negate().amount).toBe('2.50');
      expect(brl('0.00').negate().amount).toBe('0.00');
    });

    it('is immutable: operations return new instances', () => {
      const original = brl('10.00');
      const sum = original.add(brl('5.00'));
      expect(original.amount).toBe('10.00');
      expect(sum.amount).toBe('15.00');
      expect(Object.isFrozen(original)).toBe(true);
    });
  });

  describe('comparison', () => {
    it('compares values of the same currency', () => {
      expect(brl('1.00').isLessThan(brl('1.01'))).toBe(true);
      expect(brl('1.01').isLessThan(brl('1.00'))).toBe(false);
      expect(brl('2.00').isGreaterThan(brl('1.99'))).toBe(true);
      expect(brl('1.5').equals(brl('1.50'))).toBe(true);
      expect(Money.zero('BRL').isZero()).toBe(true);
      expect(brl('0.01').isPositive()).toBe(true);
    });

    it('treats different currencies as different values', () => {
      expect(brl('1.00').equals(usd('1.00'))).toBe(false);
    });
  });

  describe('currency conflicts', () => {
    it.each([
      ['add', (a: Money, b: Money) => a.add(b)],
      ['subtract', (a: Money, b: Money) => a.subtract(b)],
      ['isLessThan', (a: Money, b: Money) => a.isLessThan(b)],
      ['isGreaterThan', (a: Money, b: Money) => a.isGreaterThan(b)],
    ])('%s throws a domain error across currencies', (_name, operation) => {
      expect(() => operation(brl('1.00'), usd('1.00'))).toThrow(CurrencyMismatchError);
    });
  });

  describe('serialization', () => {
    it('serializes to the contract format', () => {
      expect(brl('25').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(JSON.stringify({ money: brl('25.5') })).toBe('{"money":{"amount":"25.50","currency":"BRL"}}');
      expect(brl('7.10').toString()).toBe('7.10 BRL');
    });

    it('round-trips through its JSON form', () => {
      const money = brl('123456.78');
      expect(Money.from(money.toJSON()).equals(money)).toBe(true);
    });
  });

  it('knows when a value no longer fits the storage precision', () => {
    const max = brl('999999999999999999.99');
    expect(max.exceedsStorageLimit()).toBe(false);
    expect(max.add(brl('0.01')).exceedsStorageLimit()).toBe(true);
  });
});
