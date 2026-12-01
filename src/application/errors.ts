/**
 * Errors raised by use cases and infrastructure adapters. Each one has a
 * stable `code` and a `kind` that adapters map to transport semantics:
 *
 *   kind            HTTP  SQS consumer
 *   VALIDATION      400   dead-letter (malformed input never becomes valid)
 *   NOT_FOUND       404   -
 *   CONFLICT        409   dead-letter (provider bug: needs a human)
 *   UNPROCESSABLE   422   dead-letter
 *   TRANSIENT       503   retry with backoff, then dead-letter
 *   PERMANENT       500   dead-letter
 *
 * Validation errors come from the domain (DomainValidationError) or from the
 * request schema and map to 400.
 */
export type ApplicationErrorKind = 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'UNPROCESSABLE' | 'TRANSIENT' | 'PERMANENT';

export abstract class ApplicationError extends Error {
  abstract readonly code: string;
  abstract readonly kind: ApplicationErrorKind;

  protected constructor(
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class WalletNotFoundError extends ApplicationError {
  readonly code = 'WALLET_NOT_FOUND';
  readonly kind = 'NOT_FOUND';

  constructor(walletId: string) {
    super(`Wallet ${walletId} not found`, { walletId });
  }
}

/** A transaction references a wallet that does not exist (body, not URL). */
export class UnknownWalletError extends ApplicationError {
  readonly code = 'WALLET_NOT_FOUND';
  readonly kind = 'UNPROCESSABLE';

  constructor(walletId: string) {
    super(`Wallet ${walletId} does not exist`, { walletId });
  }
}

export class TransactionNotFoundError extends ApplicationError {
  readonly code = 'TRANSACTION_NOT_FOUND';
  readonly kind = 'NOT_FOUND';

  constructor(reference: Readonly<Record<string, string>>) {
    super('Transaction not found', reference);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = 'WALLET_ALREADY_EXISTS';
  readonly kind = 'CONFLICT';

  /** Without arguments when raised by the unique constraint (details unknown to the adapter). */
  constructor(playerId?: string, currency?: string, existingWalletId?: string) {
    super(
      playerId === undefined
        ? 'A wallet already exists for this player and currency'
        : `Player ${playerId} already has a ${currency ?? ''} wallet`,
      {
        ...(playerId === undefined ? {} : { playerId }),
        ...(currency === undefined ? {} : { currency }),
        ...(existingWalletId === undefined ? {} : { walletId: existingWalletId }),
      },
    );
  }
}

/** Same Idempotency-Key, different business payload. Never a replay. */
export class IdempotencyKeyReusedError extends ApplicationError {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';
  readonly kind = 'CONFLICT';

  constructor(providerId: string, idempotencyKey: string, existingTransactionId: string) {
    super('Idempotency-Key was already used with a different payload', {
      providerId,
      idempotencyKey,
      transactionId: existingTransactionId,
    });
  }
}

/** New Idempotency-Key for an externalTransactionId the provider already used. */
export class ExternalTransactionIdReusedError extends ApplicationError {
  readonly code = 'EXTERNAL_TRANSACTION_ID_REUSED';
  readonly kind = 'CONFLICT';

  constructor(providerId: string, externalTransactionId: string, existingTransactionId: string) {
    super('externalTransactionId was already used under another Idempotency-Key', {
      providerId,
      externalTransactionId,
      transactionId: existingTransactionId,
    });
  }
}

/** Request-level validation outside the domain (headers, envelope shape...). */
export class RequestValidationError extends ApplicationError {
  readonly code = 'VALIDATION_FAILED';
  readonly kind = 'VALIDATION';

  constructor(
    message: string,
    readonly issues: readonly { readonly field: string; readonly message: string }[] = [],
  ) {
    super(message, { issues });
  }
}

/** Same messageId, different body: a producer bug. */
export class InboxPayloadMismatchError extends ApplicationError {
  readonly code = 'INBOX_PAYLOAD_MISMATCH';
  readonly kind = 'CONFLICT';

  constructor(consumerName: string, messageId: string) {
    super(`Message ${messageId} was already consumed with a different payload`, { consumerName, messageId });
  }
}

export class InvalidCursorError extends ApplicationError {
  readonly code = 'INVALID_CURSOR';
  readonly kind = 'VALIDATION';

  constructor() {
    super('Cursor is malformed or belongs to another wallet');
  }
}

/** Lost a race that a retry resolves (version moved, duplicate key inserted concurrently...). */
export class ConcurrencyConflictError extends ApplicationError {
  readonly code = 'CONCURRENCY_CONFLICT';
  readonly kind = 'TRANSIENT';

  constructor(
    message: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(message, { reason }, options);
  }
}

/** Infrastructure temporarily unavailable (connection, lock timeout, deadlock, broker...). */
export class TransientInfrastructureError extends ApplicationError {
  readonly code = 'TRANSIENT_FAILURE';
  readonly kind = 'TRANSIENT';

  constructor(
    message: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(message, { reason }, options);
  }
}

/** Infrastructure failure that retrying will not fix (constraint fired, data exception...). */
export class PermanentInfrastructureError extends ApplicationError {
  readonly code = 'PERMANENT_FAILURE';
  readonly kind = 'PERMANENT';

  constructor(
    message: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(message, { reason }, options);
  }
}

export function isRetryable(error: unknown): boolean {
  return error instanceof ApplicationError && error.kind === 'TRANSIENT';
}
