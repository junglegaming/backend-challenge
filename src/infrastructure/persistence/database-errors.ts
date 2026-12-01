import { ApplicationError, ConcurrencyConflictError, PermanentInfrastructureError, TransientInfrastructureError, WalletAlreadyExistsError } from '../../application/errors';
import type { Metrics } from '../../application/ports/metrics';
import { DomainError } from '../../domain/shared/domain-error';

/**
 * SQLSTATEs worth retrying later (HTTP 503 / SQS backoff): the database is
 * unreachable, overloaded, restarting, or a lock could not be obtained in time.
 */
const TRANSIENT_SQLSTATES: Readonly<Record<string, string>> = {
  '55P03': 'lock_timeout',
  '57014': 'statement_timeout',
  '25P03': 'idle_in_transaction_timeout',
  '57P01': 'admin_shutdown',
  '57P02': 'crash_shutdown',
  '57P03': 'cannot_connect_now',
  '53300': 'too_many_connections',
  '53400': 'configuration_limit_exceeded',
  '08000': 'connection_exception',
  '08001': 'connection_exception',
  '08003': 'connection_exception',
  '08004': 'connection_exception',
  '08006': 'connection_exception',
};

/** Lost a race that an immediate, bounded retry resolves. */
const RACE_SQLSTATES: Readonly<Record<string, string>> = {
  '40001': 'serialization_failure',
  '40P01': 'deadlock',
};

/** Unique violations that mean "someone else just did it": retrying turns them into a replay or a clean conflict. */
const RACE_UNIQUE_CONSTRAINTS = new Set([
  'wager_transactions_idempotency_key_uq',
  'wager_transactions_external_id_uq',
  'wager_transactions_single_reversal_uq',
  'wallet_ledger_entries_wallet_version_uq',
  'wallet_ledger_entries_transaction_wallet_uq',
  'inbox_messages_pkey',
]);

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
]);

const CONNECTION_MESSAGES = [
  /connection terminated/i,
  /timeout exceeded when trying to connect/i,
  /connection ended unexpectedly/i,
  /terminating connection/i,
  /client has encountered a connection error/i,
  /cannot use a pool after calling end/i,
  /connection (?:is )?closed/i,
];

interface DriverErrorShape {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly message?: unknown;
  readonly name?: unknown;
  readonly cause?: unknown;
}

function shape(error: unknown): DriverErrorShape {
  return error !== null && typeof error === 'object' ? (error as DriverErrorShape) : {};
}

/**
 * Maps driver/ORM errors to application errors. Errors that already belong
 * to the application or the domain pass through untouched, as do unknown
 * errors (the use case treats those as permanent).
 */
export function translateDatabaseError(error: unknown, metrics: Metrics): unknown {
  if (error instanceof ApplicationError || error instanceof DomainError) {
    return error;
  }
  const { code, constraint, message } = shape(error);
  const sqlState = typeof code === 'string' ? code : undefined;
  const text = typeof message === 'string' ? message : '';

  if (sqlState === '23505') {
    const name = typeof constraint === 'string' ? constraint : 'unknown';
    if (name === 'wallets_player_currency_uq') {
      return new WalletAlreadyExistsError();
    }
    if (RACE_UNIQUE_CONSTRAINTS.has(name)) {
      metrics.lockConflict(`unique:${name}`);
      return new ConcurrencyConflictError(`Concurrent write on ${name}`, `unique:${name}`, { cause: error });
    }
    return new PermanentInfrastructureError(`Unexpected unique violation on ${name}`, `unique:${name}`, { cause: error });
  }
  if (sqlState !== undefined && sqlState in RACE_SQLSTATES) {
    const reason = RACE_SQLSTATES[sqlState] as string;
    metrics.lockConflict(reason);
    return new ConcurrencyConflictError(`Database ${reason}`, reason, { cause: error });
  }
  if (sqlState !== undefined && sqlState in TRANSIENT_SQLSTATES) {
    const reason = TRANSIENT_SQLSTATES[sqlState] as string;
    if (reason === 'lock_timeout') {
      metrics.lockConflict(reason);
    }
    return new TransientInfrastructureError(`Database temporarily unavailable (${reason})`, reason, { cause: error });
  }
  if (
    (sqlState !== undefined && NETWORK_ERROR_CODES.has(sqlState)) ||
    shape(error).name === 'ConnectionException' ||
    CONNECTION_MESSAGES.some((pattern) => pattern.test(text))
  ) {
    return new TransientInfrastructureError('Database connection unavailable', 'connection', { cause: error });
  }
  if (sqlState !== undefined && /^[0-9A-Z]{5}$/.test(sqlState)) {
    const name = typeof constraint === 'string' ? `:${constraint}` : '';
    return new PermanentInfrastructureError(`Database rejected the operation (${sqlState}${name})`, `${sqlState}${name}`, {
      cause: error,
    });
  }
  return error;
}
