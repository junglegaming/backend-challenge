import { Money } from '../money/money';
import { InvariantViolationError } from '../shared/domain-error';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export interface LedgerEntryState {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  /**
   * Wallet version produced by this entry. Unique per wallet, so it is both
   * the ledger sequence (stable pagination cursor) and the anchor the
   * database uses to tie each balance change to exactly one entry.
   */
  readonly walletVersion: number;
  readonly createdAt: Date;
}

export type CreateLedgerEntryProps = LedgerEntryState;

/**
 * Immutable record of one balance movement. There are no mutable fields and
 * no transition methods: once created, an entry can only be read. The
 * database enforces the same thing with append-only triggers.
 */
export class WalletLedgerEntry {
  private constructor(
    readonly id: string,
    readonly walletId: string,
    readonly transactionId: string,
    readonly direction: LedgerDirection,
    readonly money: Money,
    readonly balanceBefore: Money,
    readonly balanceAfter: Money,
    readonly walletVersion: number,
    readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  /** Validates the arithmetic of the movement before creating it. */
  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const { money, balanceBefore, balanceAfter } = props;
    if (!money.isPositive()) {
      throw new InvariantViolationError('A ledger entry must move a positive amount');
    }
    if (!balanceBefore.hasCurrency(money.currency) || !balanceAfter.hasCurrency(money.currency)) {
      throw new InvariantViolationError('A ledger entry must use a single currency');
    }
    if (balanceBefore.isNegative() || balanceAfter.isNegative()) {
      throw new InvariantViolationError('A ledger entry cannot produce a negative balance');
    }
    if (!Number.isSafeInteger(props.walletVersion) || props.walletVersion < 1) {
      throw new InvariantViolationError('A ledger entry must reference a wallet version >= 1');
    }
    const entry = WalletLedgerEntry.rehydrate(props);
    if (!entry.isBalanced()) {
      throw new InvariantViolationError(
        `Unbalanced ledger entry: ${balanceBefore} ${props.direction} ${money} != ${balanceAfter}`,
      );
    }
    return entry;
  }

  /** Rebuilds a persisted entry. Persisted state is trusted: no validation. */
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.walletVersion,
      new Date(state.createdAt),
    );
  }

  /** `balanceBefore ± money === balanceAfter`. */
  isBalanced(): boolean {
    return this.balanceBefore.add(this.signedAmount()).equals(this.balanceAfter);
  }

  /** The movement as a signed amount: positive for credits, negative for debits. */
  signedAmount(): Money {
    return this.direction === LedgerDirection.Credit ? this.money : this.money.negate();
  }
}
