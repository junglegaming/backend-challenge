/**
 * Stable, machine-readable reasons persisted on REJECTED and FAILED
 * transactions. Values are part of the public contract: never rename them,
 * only add new ones.
 *
 * A REJECTED or FAILED transaction is terminal under its idempotency key, so
 * resending the same request always returns the same outcome. What the
 * provider should do next is described by `FAILURE_CODE_CATALOG`.
 */
export enum FailureCode {
  // --- business rejections (status REJECTED) ---------------------------------
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',
  BalanceLimitExceeded = 'BALANCE_LIMIT_EXCEEDED',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  ReferenceScopeMismatch = 'REFERENCE_SCOPE_MISMATCH',
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  // --- permanent infrastructure failures (status FAILED) --------------------
  ProcessingFailed = 'PROCESSING_FAILED',
}

export type FailureOutcome = 'REJECTED' | 'FAILED';

/** What the provider is expected to do after receiving the failure. */
export type ProviderAction =
  /** The request itself is wrong: correct it and submit as a new operation. */
  | 'FIX_PAYLOAD'
  /** Nothing to retry: the operation is settled as not applied. */
  | 'GIVE_UP'
  /** Needs a human on either side (reconciliation, support ticket). */
  | 'ESCALATE';

export interface FailureCodeDescriptor {
  readonly outcome: FailureOutcome;
  readonly action: ProviderAction;
  readonly description: string;
}

export const FAILURE_CODE_CATALOG: Readonly<Record<FailureCode, FailureCodeDescriptor>> = {
  [FailureCode.InsufficientFunds]: {
    outcome: 'REJECTED',
    action: 'GIVE_UP',
    description: 'BET larger than the available balance.',
  },
  [FailureCode.ReversalInsufficientFunds]: {
    outcome: 'REJECTED',
    action: 'ESCALATE',
    description: 'ROLLBACK of a credit (WIN/REFUND) would make the balance negative: the player already spent it.',
  },
  [FailureCode.CurrencyMismatch]: {
    outcome: 'REJECTED',
    action: 'FIX_PAYLOAD',
    description: 'Operation currency differs from the wallet currency.',
  },
  [FailureCode.WalletPlayerMismatch]: {
    outcome: 'REJECTED',
    action: 'FIX_PAYLOAD',
    description: 'playerId does not own the given wallet.',
  },
  [FailureCode.BalanceLimitExceeded]: {
    outcome: 'REJECTED',
    action: 'ESCALATE',
    description: 'Credit would exceed the largest representable balance.',
  },
  [FailureCode.ReferenceNotFound]: {
    outcome: 'REJECTED',
    action: 'GIVE_UP',
    description: 'The referenced transaction never arrived within the pending-reference window.',
  },
  [FailureCode.ReferenceNotProcessed]: {
    outcome: 'REJECTED',
    action: 'GIVE_UP',
    description: 'The referenced transaction exists but was rejected or failed, so there is nothing to settle against.',
  },
  [FailureCode.ReferenceKindNotAllowed]: {
    outcome: 'REJECTED',
    action: 'FIX_PAYLOAD',
    description: 'REFUND/WIN/LOSS must reference a BET; ROLLBACK must reference a BET, WIN or REFUND.',
  },
  [FailureCode.ReferenceScopeMismatch]: {
    outcome: 'REJECTED',
    action: 'FIX_PAYLOAD',
    description: 'The reference belongs to another player, wallet, currency or round.',
  },
  [FailureCode.ReferenceAmountMismatch]: {
    outcome: 'REJECTED',
    action: 'FIX_PAYLOAD',
    description: 'REFUND/ROLLBACK amount differs from the referenced amount (partial reversals are not supported).',
  },
  [FailureCode.ReferenceAlreadyReversed]: {
    outcome: 'REJECTED',
    action: 'GIVE_UP',
    description: 'The referenced transaction was already reversed by a REFUND or ROLLBACK.',
  },
  [FailureCode.ProcessingFailed]: {
    outcome: 'FAILED',
    action: 'ESCALATE',
    description: 'Permanent infrastructure error while processing; recorded for audit, never retried automatically.',
  },
};
