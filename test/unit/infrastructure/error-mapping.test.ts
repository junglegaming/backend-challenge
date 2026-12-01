import { describe, expect, it } from 'bun:test';
import {
  ConcurrencyConflictError,
  PermanentInfrastructureError,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
} from '../../../src/application/errors';
import { NOOP_METRICS } from '../../../src/application/ports/metrics';
import { loadConfig } from '../../../src/infrastructure/config/app-config';
import { submissionStatusCode } from '../../../src/infrastructure/http/presenters';
import { translateDatabaseError } from '../../../src/infrastructure/persistence/database-errors';
import { WagerTransactionStatus } from '../../../src/domain/wagering/wager-transaction';

const pgError = (code: string, constraint?: string) => Object.assign(new Error(`pg ${code}`), { code, constraint });

describe('database error classification', () => {
  it.each([
    ['55P03', 'lock_timeout'],
    ['57014', 'statement_timeout'],
    ['57P01', 'admin_shutdown'],
    ['53300', 'too_many_connections'],
    ['08006', 'connection_exception'],
  ])('%s is transient (%s): retry later', (code, reason) => {
    const error = translateDatabaseError(pgError(code), NOOP_METRICS);
    expect(error).toBeInstanceOf(TransientInfrastructureError);
    expect((error as TransientInfrastructureError).reason).toBe(reason);
  });

  it('treats network failures as transient', () => {
    expect(translateDatabaseError(pgError('ECONNREFUSED'), NOOP_METRICS)).toBeInstanceOf(TransientInfrastructureError);
    expect(translateDatabaseError(new Error('Connection terminated unexpectedly'), NOOP_METRICS)).toBeInstanceOf(
      TransientInfrastructureError,
    );
  });

  it.each([['40001'], ['40P01']])('%s (serialization/deadlock) is a race worth an immediate retry', (code) => {
    expect(translateDatabaseError(pgError(code), NOOP_METRICS)).toBeInstanceOf(ConcurrencyConflictError);
  });

  it('maps unique violations by constraint', () => {
    expect(translateDatabaseError(pgError('23505', 'wallets_player_currency_uq'), NOOP_METRICS)).toBeInstanceOf(
      WalletAlreadyExistsError,
    );
    expect(translateDatabaseError(pgError('23505', 'wager_transactions_idempotency_key_uq'), NOOP_METRICS)).toBeInstanceOf(
      ConcurrencyConflictError,
    );
    expect(translateDatabaseError(pgError('23505', 'something_else'), NOOP_METRICS)).toBeInstanceOf(
      PermanentInfrastructureError,
    );
  });

  it('treats integrity violations raised by the schema guards as permanent', () => {
    const error = translateDatabaseError(pgError('23514', 'wallet_ledger_consistency'), NOOP_METRICS);
    expect(error).toBeInstanceOf(PermanentInfrastructureError);
    expect((error as PermanentInfrastructureError).reason).toBe('23514:wallet_ledger_consistency');
  });

  it('leaves unknown errors untouched', () => {
    const bug = new TypeError('undefined is not a function');
    expect(translateDatabaseError(bug, NOOP_METRICS)).toBe(bug);
  });
});

describe('HTTP status of a submission', () => {
  it.each([
    [WagerTransactionStatus.Processed, 201],
    [WagerTransactionStatus.PendingReference, 202],
    [WagerTransactionStatus.Rejected, 422],
    [WagerTransactionStatus.Failed, 500],
  ])('%s -> %d (identical on replay)', (status, code) => {
    expect(submissionStatusCode(status)).toBe(code);
  });
});

describe('configuration', () => {
  const minimal = { DATABASE_URL: 'postgres://localhost/db' };

  it('applies defaults', () => {
    const config = loadConfig(minimal);
    expect(config.roles).toEqual(new Set(['api', 'consumer', 'outbox-relay', 'reference-resolver']));
    expect(config.sqs.maxAttempts).toBe(5);
    expect(config.references.maxAttempts).toBe(12);
    expect(config.faultInjection.size).toBe(0);
  });

  it('rejects unknown roles and invalid values', () => {
    expect(() => loadConfig({ ...minimal, APP_ROLES: 'api,cron' })).toThrow(/unknown role/);
    expect(() => loadConfig({ ...minimal, SQS_MAX_MESSAGES: '11' })).toThrow(/SQS_MAX_MESSAGES/);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});
