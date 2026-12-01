import { describe, expect, it } from 'bun:test';
import { ExternalTransactionIdReusedError, IdempotencyKeyReusedError } from '../../../src/application/errors';
import { NOOP_METRICS } from '../../../src/application/ports/metrics';
import type { TransactionScope } from '../../../src/application/ports/repositories';
import type { AppLogger } from '../../../src/application/ports/system';
import { SubmitWagerTransactionUseCase, type SubmitWagerTransactionCommand } from '../../../src/application/wagering/submit-wager-transaction.use-case';
import { DomainValidationError } from '../../../src/domain/shared/domain-error';
import { WagerTransactionKind, type WagerTransaction } from '../../../src/domain/wagering/wager-transaction';
import { openWallet, PLAYER_ID, settlementService, T0, WALLET_ID } from '../../support/builders';

/*
 * Decisions of the use case that need no database: idempotency (replay vs
 * conflict) and validation before any I/O. Persistence, locking and races are
 * covered by the integration and concurrency suites on real PostgreSQL/SQS.
 */

const silent: AppLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const context = { source: 'http' as const, correlationId: 'corr' };

const command: SubmitWagerTransactionCommand = {
  providerId: 'provider-a',
  externalTransactionId: 'tx-1',
  idempotencyKey: 'provider-a:tx-1',
  playerId: PLAYER_ID,
  walletId: WALLET_ID,
  roundId: 'round-1',
  gameId: 'game',
  kind: WagerTransactionKind.Bet,
  money: { amount: '10.00', currency: 'BRL' },
};

function useCaseOver(scope: Partial<Record<keyof TransactionScope, unknown>>) {
  return new SubmitWagerTransactionUseCase(
    { run: (work) => work(scope as TransactionScope) },
    settlementService(),
    { now: () => T0 },
    { next: () => crypto.randomUUID() },
    NOOP_METRICS,
    silent,
  );
}

/** A transaction stored exactly as the use case stores it. */
async function stored(): Promise<WagerTransaction> {
  let inserted: WagerTransaction | undefined;
  await useCaseOver({
    transactions: {
      findByIdempotencyKey: async () => undefined,
      findByExternalId: async () => undefined,
      insert: async (tx: WagerTransaction) => {
        inserted = tx;
      },
    },
    wallets: { lockById: async () => openWallet('100.00'), save: async () => undefined },
    outbox: { add: async () => undefined },
  }).execute(command, context);
  return inserted as WagerTransaction;
}

/** Committed history only; the wallet lock must never be reached. */
function withHistory(lookups: { byKey?: WagerTransaction; byExternalId?: WagerTransaction }) {
  return useCaseOver({
    transactions: {
      findByIdempotencyKey: async () => lookups.byKey,
      findByExternalId: async () => lookups.byExternalId,
    },
    wallets: {
      lockById: async () => {
        throw new Error('a replay or a conflict must be answered before the wallet lock');
      },
    },
  });
}

describe('SubmitWagerTransactionUseCase', () => {
  it('replays a committed operation without taking the wallet lock', async () => {
    const original = await stored();
    const result = await withHistory({ byKey: original }).execute(command, context);
    expect(result).toEqual({ type: 'SETTLED', transaction: original, idempotentReplay: true });
  });

  it('refuses the same idempotency key with a divergent payload', async () => {
    const original = await stored();
    const divergent = { ...command, money: { amount: '10.01', currency: 'BRL' } };
    await expect(withHistory({ byKey: original }).execute(divergent, context)).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it('refuses a new key for an external id already used', async () => {
    const original = await stored();
    await expect(
      withHistory({ byExternalId: original }).execute({ ...command, idempotencyKey: 'another-key' }, context),
    ).rejects.toBeInstanceOf(ExternalTransactionIdReusedError);
  });

  it('answers a replay when the competing request committed between the two lookups', async () => {
    // The key lookup ran before the competing commit, the external id lookup after it.
    const original = await stored();
    const result = await withHistory({ byExternalId: original }).execute(command, context);
    expect(result).toMatchObject({ type: 'SETTLED', idempotentReplay: true });
  });

  it('validates the command before touching the database', async () => {
    const untouched = useCaseOver({});
    await expect(untouched.execute({ ...command, money: { amount: '1.001', currency: 'BRL' } }, context)).rejects.toBeInstanceOf(
      DomainValidationError,
    );
    await expect(untouched.execute({ ...command, kind: WagerTransactionKind.Refund }, context)).rejects.toBeInstanceOf(DomainValidationError);
  });
});
