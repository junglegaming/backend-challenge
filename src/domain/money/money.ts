import { DomainError, DomainValidationError } from '../shared/domain-error';

/** Wire/DTO representation of an amount of money. */
export interface MoneyProps {
  /** Decimal string with at most two fractional digits, e.g. "25.00". */
  amount: string;
  /** ISO-4217 alphabetic code, e.g. "BRL". */
  currency: string;
}

export class InvalidMoneyError extends DomainValidationError {
  constructor(message: string, field = 'amount') {
    super('INVALID_MONEY', message, field);
  }

  /** Same error, located inside a payload (e.g. "money.amount"). */
  at(path: string): InvalidMoneyError {
    return new InvalidMoneyError(this.message, `${path}.${this.field ?? 'amount'}`);
  }
}

/** Parses a money field of a command, reporting errors with the field path. */
export function moneyAt(path: string, props: MoneyProps): Money {
  try {
    return Money.from(props);
  } catch (error) {
    throw error instanceof InvalidMoneyError ? error.at(path) : error;
  }
}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Currency mismatch: expected ${expected}, got ${actual}`);
  }
}

/** Fixed scale for every currency handled by this service (see ARCHITECTURE.md). */
export const MONEY_SCALE = 2;
/** Largest integer part accepted; matches the NUMERIC(20, 2) columns. */
export const MONEY_MAX_INTEGER_DIGITS = 18;

const MINOR_UNITS_PER_UNIT = 10n ** BigInt(MONEY_SCALE);
const MAX_MINOR_UNITS = 10n ** BigInt(MONEY_MAX_INTEGER_DIGITS + MONEY_SCALE) - 1n;

/**
 * Plain decimal: no sign, no exponent, no leading zeros, no thousands
 * separators, at most two fractional digits. `\d` without the `u` flag only
 * matches ASCII digits, so "١٢" or full-width digits are rejected as well.
 */
const AMOUNT_PATTERN = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/**
 * Immutable monetary value.
 *
 * The amount is kept as an integer number of minor units (`bigint`), so every
 * operation is exact: there is no binary floating point anywhere on the path,
 * and nothing is ever rounded. Inputs with more precision than the scale are
 * rejected instead of rounded.
 */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /**
   * Parses an input contract. Rejects anything that is not a plain,
   * non-negative decimal string with at most two fractional digits.
   */
  static from(props: MoneyProps): Money {
    if (props === null || typeof props !== 'object') {
      throw new InvalidMoneyError('Money must be an object with amount and currency', 'money');
    }
    const currency = Money.parseCurrency(props.currency);
    const { amount } = props;
    if (typeof amount !== 'string') {
      throw new InvalidMoneyError('Amount must be a decimal string');
    }
    const match = AMOUNT_PATTERN.exec(amount);
    if (match === null) {
      throw new InvalidMoneyError(
        `Amount "${amount.slice(0, 32)}" is not a non-negative decimal with at most ${MONEY_SCALE} fractional digits`,
      );
    }
    const integerPart = match[1] ?? '0';
    const fractionPart = (match[2] ?? '').padEnd(MONEY_SCALE, '0');
    if (integerPart.length > MONEY_MAX_INTEGER_DIGITS) {
      throw new InvalidMoneyError(`Amount exceeds ${MONEY_MAX_INTEGER_DIGITS} integer digits`);
    }
    return new Money(BigInt(integerPart) * MINOR_UNITS_PER_UNIT + BigInt(fractionPart), currency);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.parseCurrency(currency));
  }

  get amount(): string {
    const negative = this.minorUnits < 0n;
    const absolute = negative ? -this.minorUnits : this.minorUnits;
    const integer = absolute / MINOR_UNITS_PER_UNIT;
    const fraction = (absolute % MINOR_UNITS_PER_UNIT).toString().padStart(MONEY_SCALE, '0');
    return `${negative ? '-' : ''}${integer}.${fraction}`;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  isGreaterThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits > other.minorUnits;
  }

  /** True when the value no longer fits the persisted NUMERIC(20, 2) range. */
  exceedsStorageLimit(): boolean {
    return this.minorUnits > MAX_MINOR_UNITS || this.minorUnits < -MAX_MINOR_UNITS;
  }

  /** Value equality; different currencies are simply not equal. */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  hasCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parseCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidMoneyError('Currency must be an ISO-4217 alphabetic code (e.g. "BRL")', 'currency');
    }
    return currency;
  }
}
