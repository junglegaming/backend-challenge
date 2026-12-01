import { Money } from '../money/money';
import { DomainError, DomainValidationError, InvariantViolationError } from '../shared/domain-error';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';

export enum WagerTransactionKind {
  /** Internal: credit created together with a wallet. Never accepted from API or queue. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export const SUBMITTABLE_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

export type SubmittableKind = (typeof SUBMITTABLE_KINDS)[number];

export enum WagerTransactionStatus {
  /** Accepted, not yet applied. Only exists inside the unit of work that settles it. */
  Pending = 'PENDING',
  /** Waiting for the referenced transaction; re-evaluated by the reference worker. */
  PendingReference = 'PENDING_REFERENCE',
  /** Applied (terminal). */
  Processed = 'PROCESSED',
  /** Business rule violation (terminal). */
  Rejected = 'REJECTED',
  /** Permanent infrastructure error (terminal, kept for audit). */
  Failed = 'FAILED',
}

export const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/** Provider id used by internal transactions; external ids can never start with "_". */
export const INTERNAL_PROVIDER_ID = '_internal';

/** Which kinds each kind may reference. */
const ALLOWED_REFERENCE_KINDS: Readonly<Record<WagerTransactionKind, readonly WagerTransactionKind[]>> = {
  [WagerTransactionKind.Opening]: [],
  [WagerTransactionKind.Bet]: [],
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund],
};

export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(transactionId: string, from: WagerTransactionStatus, to: WagerTransactionStatus) {
    super(`Transaction ${transactionId} cannot move from ${from} to ${to}`);
  }
}

export interface CreateWagerTransactionProps {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  /** Provider-side id of the referenced transaction (not the internal id). */
  readonly referenceExternalTransactionId?: string | undefined;
  readonly createdAt: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  readonly status: WagerTransactionStatus;
  readonly referenceTransactionId?: string | undefined;
  readonly failureCode?: FailureCode | undefined;
  readonly processedAt?: Date | undefined;
  /** Wallet balance observed when the transaction reached its current status. */
  readonly balanceAfter?: Money | undefined;
  readonly referenceAttempts: number;
  readonly nextReferenceAttemptAt?: Date | undefined;
  readonly updatedAt: Date;
}

export interface CreateOpeningProps {
  readonly id: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly money: Money;
  readonly payloadHash: string;
  readonly createdAt: Date;
}

/**
 * A provider operation against one wallet.
 *
 * State machine (anything not listed throws InvalidTransactionStateError):
 *
 *   PENDING ──────────┬──> PROCESSED
 *        │            ├──> REJECTED
 *        ▼            └──> FAILED
 *   PENDING_REFERENCE ─┬─> PROCESSED | REJECTED | FAILED
 *        ▲             │
 *        └─────────────┘  (another failed resolution attempt)
 *
 * PROCESSED, REJECTED and FAILED are terminal.
 */
export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerTransactionKind,
    readonly money: Money,
    readonly referenceExternalTransactionId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
    private _balanceAfter: Money | undefined,
    private _referenceAttempts: number,
    private _nextReferenceAttemptAt: Date | undefined,
    private _updatedAt: Date,
  ) {}

  /** Born PENDING. Validates the reference requirement of each kind. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    const { kind, money } = props;
    if (!(SUBMITTABLE_KINDS as readonly WagerTransactionKind[]).includes(kind)) {
      throw new DomainValidationError('UNSUPPORTED_KIND', `Kind ${String(kind)} cannot be submitted`, 'kind');
    }
    const reference = props.referenceExternalTransactionId;
    if (WagerTransaction.kindRequiresReference(kind) && reference === undefined) {
      throw new DomainValidationError(
        'REFERENCE_REQUIRED',
        `${kind} requires referenceExternalTransactionId`,
        'referenceExternalTransactionId',
      );
    }
    if (ALLOWED_REFERENCE_KINDS[kind].length === 0 && reference !== undefined) {
      throw new DomainValidationError(
        'REFERENCE_NOT_ALLOWED',
        `${kind} cannot reference another transaction`,
        'referenceExternalTransactionId',
      );
    }
    if (reference !== undefined && reference === props.externalTransactionId) {
      throw new DomainValidationError(
        'SELF_REFERENCE',
        'A transaction cannot reference itself',
        'referenceExternalTransactionId',
      );
    }
    if (money.isNegative()) {
      throw new DomainValidationError('NEGATIVE_AMOUNT', 'Amount cannot be negative', 'money.amount');
    }
    if (kind !== WagerTransactionKind.Loss && !money.isPositive()) {
      throw new DomainValidationError('NON_POSITIVE_AMOUNT', `${kind} amount must be greater than zero`, 'money.amount');
    }
    return WagerTransaction.pending(props);
  }

  /** The internal credit that funds a wallet opened with a positive balance. */
  static createOpening(props: CreateOpeningProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvariantViolationError('An OPENING transaction must credit a positive amount');
    }
    return WagerTransaction.pending({
      id: props.id,
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening:${props.walletId}`,
      idempotencyKey: `opening:${props.walletId}`,
      payloadHash: props.payloadHash,
      walletId: props.walletId,
      playerId: props.playerId,
      roundId: `opening:${props.walletId}`,
      gameId: INTERNAL_PROVIDER_ID,
      kind: WagerTransactionKind.Opening,
      money: props.money,
      createdAt: props.createdAt,
    });
  }

  /** Reconstruction from persistence: no transition rule is re-validated. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      new Date(state.createdAt),
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt === undefined ? undefined : new Date(state.processedAt),
      state.balanceAfter,
      state.referenceAttempts,
      state.nextReferenceAttemptAt === undefined ? undefined : new Date(state.nextReferenceAttemptAt),
      new Date(state.updatedAt),
    );
  }

  private static pending(props: CreateWagerTransactionProps): WagerTransaction {
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      props.createdAt,
    );
  }

  private static kindRequiresReference(kind: WagerTransactionKind): boolean {
    return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  get balanceAfter(): Money | undefined {
    return this._balanceAfter;
  }

  get referenceAttempts(): number {
    return this._referenceAttempts;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  // ---- transitions ---------------------------------------------------------

  markProcessed(referenceTransactionId: string | undefined, at: Date, balanceAfter: Money): void {
    this.assertCanMoveTo(WagerTransactionStatus.Processed);
    if (this.hasReference() && referenceTransactionId === undefined) {
      throw new InvariantViolationError(`Transaction ${this.id} must be settled against its reference`);
    }
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
    this._balanceAfter = balanceAfter;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  /** Records a resolution attempt that did not find a settled reference. */
  markPendingReference(at: Date, nextAttemptAt: Date): void {
    this.assertCanMoveTo(WagerTransactionStatus.PendingReference);
    if (!this.hasReference()) {
      throw new InvariantViolationError(`Transaction ${this.id} has no reference to wait for`);
    }
    this._status = WagerTransactionStatus.PendingReference;
    this._referenceAttempts += 1;
    this._nextReferenceAttemptAt = nextAttemptAt;
    this._updatedAt = at;
  }

  reject(code: FailureCode, at: Date, observedBalance?: Money): void {
    this.assertCanMoveTo(WagerTransactionStatus.Rejected);
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._balanceAfter = observedBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertCanMoveTo(WagerTransactionStatus.Failed);
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  // ---- domain queries ------------------------------------------------------

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  /** False for LOSS: it records the round outcome without moving money. */
  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  /** True for REFUND and ROLLBACK. */
  requiresReference(): boolean {
    return WagerTransaction.kindRequiresReference(this.kind);
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  hasReference(): boolean {
    return this.referenceExternalTransactionId !== undefined;
  }

  acceptsReferenceKind(kind: WagerTransactionKind): boolean {
    return ALLOWED_REFERENCE_KINDS[this.kind].includes(kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /**
   * Direction of the ledger movement this transaction produces. ROLLBACK is
   * the inverse of whatever its reference moved.
   */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback: {
        if (reference === undefined || !this.acceptsReferenceKind(reference.kind)) {
          throw new InvariantViolationError('ROLLBACK direction depends on a BET, WIN or REFUND reference');
        }
        return reference.ledgerDirectionFor() === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
      }
      case WagerTransactionKind.Loss:
        throw new InvariantViolationError('LOSS does not move the balance');
    }
  }

  private assertCanMoveTo(target: WagerTransactionStatus): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this.id, this._status, target);
    }
  }
}
