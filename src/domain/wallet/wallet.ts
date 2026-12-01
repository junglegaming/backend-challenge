import { CurrencyMismatchError, Money } from '../money/money';
import { DomainError, InvariantViolationError } from '../shared/domain-error';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export const INITIAL_WALLET_VERSION = 1;

export interface WalletState {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
  readonly balance: Money;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Identifies the ledger entry a balance movement produces. */
export interface WalletMovement {
  readonly entryId: string;
  readonly transactionId: string;
  readonly money: Money;
  readonly at: Date;
}

export interface OpenWalletProps {
  readonly id: string;
  readonly playerId: string;
  readonly initialBalance: Money;
  readonly openedAt: Date;
  /** Required when the initial balance is positive: it becomes the OPENING credit. */
  readonly opening?: { readonly entryId: string; readonly transactionId: string };
}

export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor(walletId: string) {
    super(`Wallet ${walletId} has insufficient funds for this debit`);
  }
}

export class BalanceLimitExceededError extends DomainError {
  readonly code = 'BALANCE_LIMIT_EXCEEDED';

  constructor(walletId: string) {
    super(`Wallet ${walletId} balance would exceed the supported limit`);
  }
}

/**
 * Wallet aggregate root.
 *
 * The balance only changes through `debit`/`credit`, and each change records
 * exactly one immutable ledger entry inside the aggregate, so balance and
 * ledger cannot drift apart. The entries stay in the aggregate until the
 * repository persists them together with the new balance.
 *
 * `version` starts at 1 when the wallet is opened (an opening credit does not
 * bump it) and increments by exactly one on every later balance change.
 */
export class Wallet {
  private uncommittedEntries: WalletLedgerEntry[] = [];

  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): Wallet {
    const { initialBalance } = props;
    if (initialBalance.isNegative()) {
      throw new InvariantViolationError('A wallet cannot be opened with a negative balance');
    }
    const wallet = new Wallet(
      props.id,
      props.playerId,
      initialBalance.currency,
      Money.zero(initialBalance.currency),
      INITIAL_WALLET_VERSION,
      props.openedAt,
      props.openedAt,
    );
    if (initialBalance.isPositive()) {
      if (props.opening === undefined) {
        throw new InvariantViolationError('A positive opening balance requires an OPENING movement');
      }
      wallet.record(
        LedgerDirection.Credit,
        { ...props.opening, money: initialBalance, at: props.openedAt },
        false,
      );
    }
    return wallet;
  }

  /** Reconstruction from persistence: does not re-validate transitions. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      new Date(state.createdAt),
      new Date(state.updatedAt),
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  acceptsCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  canCredit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.add(money).exceedsStorageLimit();
  }

  debit(movement: WalletMovement): WalletLedgerEntry {
    if (!this.canDebit(movement.money)) {
      throw new InsufficientFundsError(this.id);
    }
    return this.record(LedgerDirection.Debit, movement, true);
  }

  credit(movement: WalletMovement): WalletLedgerEntry {
    if (!this.canCredit(movement.money)) {
      throw new BalanceLimitExceededError(this.id);
    }
    return this.record(LedgerDirection.Credit, movement, true);
  }

  /** Ledger entries produced since the wallet was loaded, in order. */
  peekUncommittedEntries(): readonly WalletLedgerEntry[] {
    return [...this.uncommittedEntries];
  }

  /** Hands the pending entries to the repository and clears them. */
  pullUncommittedEntries(): readonly WalletLedgerEntry[] {
    const entries = this.uncommittedEntries;
    this.uncommittedEntries = [];
    return entries;
  }

  toState(): WalletState {
    return {
      id: this.id,
      playerId: this.playerId,
      currency: this.currency,
      balance: this._balance,
      version: this._version,
      createdAt: this.createdAt,
      updatedAt: this._updatedAt,
    };
  }

  private record(direction: LedgerDirection, movement: WalletMovement, bumpVersion: boolean): WalletLedgerEntry {
    this.assertSameCurrency(movement.money);
    const balanceBefore = this._balance;
    const balanceAfter =
      direction === LedgerDirection.Credit ? balanceBefore.add(movement.money) : balanceBefore.subtract(movement.money);
    const version = bumpVersion ? this._version + 1 : this._version;

    // `create` re-checks the arithmetic and refuses a negative balance.
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      direction,
      money: movement.money,
      balanceBefore,
      balanceAfter,
      walletVersion: version,
      createdAt: movement.at,
    });

    this._balance = balanceAfter;
    this._version = version;
    this._updatedAt = movement.at;
    this.uncommittedEntries.push(entry);
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (!money.hasCurrency(this.currency)) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
