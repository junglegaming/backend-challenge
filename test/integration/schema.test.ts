import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { createOrm } from '../../src/infrastructure/persistence/orm';
import { createTestDatabase, settingsFor, type TestDatabase } from '../support/infra';

/*
 * The schema is the last line of defence: these tests bypass the application
 * and write SQL directly, proving PostgreSQL itself refuses every state the
 * domain promises can never exist.
 */

interface PgError {
  errno?: string;
  constraint?: string;
  message: string;
}

async function expectRejected(work: Promise<unknown>, expected: { errno?: string; constraint?: string }) {
  let error: PgError | undefined;
  try {
    await work;
  } catch (caught) {
    error = caught as PgError;
  }
  expect(error).toBeDefined();
  if (expected.errno !== undefined) expect(error?.errno).toBe(expected.errno);
  if (expected.constraint !== undefined) expect(error?.constraint ?? error?.message).toContain(expected.constraint);
}

const HASH = 'a'.repeat(64);

/** A consistent wallet (+ OPENING credit) written with plain SQL in one transaction. */
async function seedWallet(sql: SQL, balance = '100.00') {
  const walletId = randomUUID();
  const openingId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`insert into wallets (id, player_id, currency, balance, version, created_at, updated_at)
             values (${walletId}, ${randomUUID()}, 'BRL', ${balance}, 1, now(), now())`;
    await tx`insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
               wallet_id, player_id, round_id, game_id, kind, amount, currency, status, balance_after, balance_after_currency,
               correlation_id, source, created_at, updated_at, processed_at)
             select ${openingId}, '_internal', 'opening:' || id, 'opening:' || id, ${HASH}, id, player_id, 'opening', '_internal',
                    'OPENING', ${balance}, 'BRL', 'PROCESSED', ${balance}, 'BRL', 'seed', 'internal', now(), now(), now()
               from wallets where id = ${walletId}`;
    await tx`insert into wallet_ledger_entries (id, wallet_id, currency, transaction_id, direction, amount,
               balance_before, balance_after, wallet_version, created_at)
             values (${randomUUID()}, ${walletId}, 'BRL', ${openingId}, 'CREDIT', ${balance}, 0, ${balance}, 1, now())`;
  });
  return { walletId, openingId };
}

async function insertTransaction(
  sql: SQL,
  walletId: string,
  fields: { kind: string; status: string; amount: string; failureCode?: string; reference?: string; referenceId?: string; externalId?: string },
) {
  const id = randomUUID();
  const externalId = fields.externalId ?? `ext-${id}`;
  await sql`insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
              wallet_id, player_id, round_id, game_id, kind, amount, currency, status, failure_code,
              reference_external_transaction_id, reference_transaction_id, correlation_id, source,
              created_at, updated_at, processed_at)
            select ${id}, 'provider-a', ${externalId}, ${'k:' + externalId}, ${HASH}, id, player_id, 'r1', 'g1',
                   ${fields.kind}, ${fields.amount}, 'BRL', ${fields.status}, ${fields.failureCode ?? null},
                   ${fields.reference ?? null}, ${fields.referenceId ?? null}, 'seed', 'http', now(), now(),
                   ${fields.status === 'PROCESSED' ? new Date() : null}
              from wallets where id = ${walletId}`;
  return id;
}

describe('database schema', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db.drop();
  });

  describe('migrations', () => {
    it('apply, revert completely and apply again', async () => {
      const empty = await createTestDatabase({ migrated: false });
      const orm = await createOrm(settingsFor(empty.url, 2));
      try {
        expect((await orm.migrator.up()).map((m) => m.name)).toHaveLength(2);
        expect((await orm.migrator.down({ to: 0 })).length).toBe(2);
        const [leftovers] = await empty.sql`
          select (select count(*) from pg_tables where schemaname = 'public' and tablename <> 'mikro_orm_migrations')::int as tables,
                 (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public')::int as functions`;
        expect(leftovers).toEqual({ tables: 0, functions: 0 });
        expect((await orm.migrator.up()).length).toBe(2);
        expect(await orm.migrator.getPending()).toHaveLength(0);
      } finally {
        await orm.close(true);
        await empty.drop();
      }
    });
  });

  describe('wallets', () => {
    it('allows a single wallet per player and currency', async () => {
      const playerId = randomUUID();
      await db.sql`insert into wallets values (${randomUUID()}, ${playerId}, 'BRL', 0, 1, now(), now())`;
      await expectRejected(db.sql`insert into wallets values (${randomUUID()}, ${playerId}, 'BRL', 0, 1, now(), now())`, {
        errno: '23505',
        constraint: 'wallets_player_currency_uq',
      });
      await db.sql`insert into wallets values (${randomUUID()}, ${playerId}, 'USD', 0, 1, now(), now())`;
    });

    it('never stores a negative balance', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(db.sql`update wallets set balance = -0.01, version = version + 1 where id = ${walletId}`, {
        errno: '23514',
        constraint: 'wallets_balance_non_negative',
      });
    });

    it('refuses a balance change without a matching ledger entry (checked at commit)', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(
        db.sql.begin(async (tx) => {
          await tx`update wallets set balance = 150, version = 2, updated_at = now() where id = ${walletId}`;
        }),
        { errno: '23514', constraint: 'wallet_ledger_consistency' },
      );
      const [row] = await db.sql`select balance::text, version from wallets where id = ${walletId}`;
      expect(row).toEqual({ balance: '100.00', version: '1' });
    });

    it('moves the version by exactly one per balance change, and never alone', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(db.sql`update wallets set balance = 90, version = version + 2 where id = ${walletId}`, {
        constraint: 'wallets_version_semantics',
      });
      await expectRejected(db.sql`update wallets set version = version + 1 where id = ${walletId}`, {
        constraint: 'wallets_version_semantics',
      });
    });

    it('cannot be deleted', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(db.sql`delete from wallets where id = ${walletId}`, { constraint: 'wallets_no_delete' });
    });
  });

  describe('ledger', () => {
    it('accepts a consistent movement: transaction + entry + balance in one commit', async () => {
      const { walletId } = await seedWallet(db.sql);
      await db.sql.begin(async (tx) => {
        const betId = await insertTransaction(tx as unknown as SQL, walletId, { kind: 'BET', status: 'PROCESSED', amount: '30.00' });
        await tx`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${betId}, 'DEBIT', 30, 100, 70, 2, now())`;
        await tx`update wallets set balance = 70, version = 2, updated_at = now() where id = ${walletId}`;
      });
      const [row] = await db.sql`select balance::text from wallets where id = ${walletId}`;
      expect(row?.balance).toBe('70.00');
    });

    it('is append-only: no UPDATE, DELETE or TRUNCATE', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(db.sql`update wallet_ledger_entries set amount = 1 where wallet_id = ${walletId}`, {
        errno: '23001',
        constraint: 'wallet_ledger_entries_append_only',
      });
      await expectRejected(db.sql`delete from wallet_ledger_entries where wallet_id = ${walletId}`, {
        errno: '23001',
        constraint: 'wallet_ledger_entries_append_only',
      });
      await expectRejected(db.sql`truncate wallet_ledger_entries cascade`, { errno: '23001' });
    });

    it('checks the arithmetic of each entry', async () => {
      const { walletId } = await seedWallet(db.sql);
      const betId = await insertTransaction(db.sql, walletId, { kind: 'BET', status: 'PENDING', amount: '30.00' });
      await expectRejected(
        db.sql`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${betId}, 'DEBIT', 30, 100, 80, 2, now())`,
        { errno: '23514', constraint: 'wallet_ledger_entries_balanced' },
      );
    });

    it('chains entries: each one starts where the previous ended', async () => {
      const { walletId } = await seedWallet(db.sql);
      const betId = await insertTransaction(db.sql, walletId, { kind: 'BET', status: 'PENDING', amount: '30.00' });
      await expectRejected(
        db.sql`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${betId}, 'DEBIT', 30, 90, 60, 2, now())`,
        { errno: '23514', constraint: 'wallet_ledger_entries_chain' },
      );
      await expectRejected(
        db.sql`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${betId}, 'DEBIT', 30, 100, 70, 3, now())`,
        { errno: '23514', constraint: 'wallet_ledger_entries_chain' },
      );
    });

    it('only records entries of PROCESSED, balance-moving transactions', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(
        db.sql.begin(async (tx) => {
          const rejected = await insertTransaction(tx as unknown as SQL, walletId, {
            kind: 'BET',
            status: 'REJECTED',
            amount: '30.00',
            failureCode: 'INSUFFICIENT_FUNDS',
          });
          await tx`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${rejected}, 'DEBIT', 30, 100, 70, 2, now())`;
          await tx`update wallets set balance = 70, version = 2 where id = ${walletId}`;
        }),
        { errno: '23514', constraint: 'wallet_ledger_entries_transaction_processed' },
      );
    });

    it('rejects a PROCESSED balance-moving transaction without its entry', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(insertTransaction(db.sql, walletId, { kind: 'WIN', status: 'PROCESSED', amount: '5.00' }), {
        errno: '23514',
        constraint: 'wager_transactions_ledger_backed',
      });
      // LOSS never moves money, so it needs no entry.
      await insertTransaction(db.sql, walletId, { kind: 'LOSS', status: 'PROCESSED', amount: '0.00' });
    });
  });

  describe('wager transactions', () => {
    it('keeps the idempotency key and the external id unique per provider', async () => {
      const { walletId } = await seedWallet(db.sql);
      await insertTransaction(db.sql, walletId, { kind: 'LOSS', status: 'PROCESSED', amount: '0.00', externalId: 'dup-1' });
      await expectRejected(
        insertTransaction(db.sql, walletId, { kind: 'LOSS', status: 'PROCESSED', amount: '0.00', externalId: 'dup-1' }),
        { errno: '23505' },
      );
    });

    it('requires a reference for REFUND and ROLLBACK', async () => {
      const { walletId } = await seedWallet(db.sql);
      await expectRejected(insertTransaction(db.sql, walletId, { kind: 'REFUND', status: 'PENDING', amount: '1.00' }), {
        errno: '23514',
        constraint: 'wager_transactions_reference_required',
      });
    });

    it('is immutable once terminal', async () => {
      const { walletId } = await seedWallet(db.sql);
      const id = await insertTransaction(db.sql, walletId, {
        kind: 'BET',
        status: 'REJECTED',
        amount: '1.00',
        failureCode: 'INSUFFICIENT_FUNDS',
      });
      await expectRejected(db.sql`update wager_transactions set failure_code = 'CURRENCY_MISMATCH' where id = ${id}`, {
        constraint: 'wager_transactions_terminal_immutable',
      });
      await expectRejected(db.sql`delete from wager_transactions where id = ${id}`, {
        constraint: 'wager_transactions_no_delete',
      });
    });

    it('never changes identity fields', async () => {
      const { walletId } = await seedWallet(db.sql);
      const id = await insertTransaction(db.sql, walletId, { kind: 'BET', status: 'PENDING', amount: '1.00' });
      await expectRejected(db.sql`update wager_transactions set amount = 2 where id = ${id}`, {
        constraint: 'wager_transactions_identity_immutable',
      });
    });

    it('reverses a transaction at most once, whichever reversal kind comes first', async () => {
      const { walletId } = await seedWallet(db.sql);
      let betId = '';
      await db.sql.begin(async (tx) => {
        betId = await insertTransaction(tx as unknown as SQL, walletId, { kind: 'BET', status: 'PROCESSED', amount: '10.00', externalId: 'bet-x' });
        await tx`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${betId}, 'DEBIT', 10, 100, 90, 2, now())`;
        await tx`update wallets set balance = 90, version = 2 where id = ${walletId}`;
      });
      await db.sql.begin(async (tx) => {
        const refund = await insertTransaction(tx as unknown as SQL, walletId, {
          kind: 'REFUND',
          status: 'PROCESSED',
          amount: '10.00',
          reference: 'bet-x',
          referenceId: betId,
        });
        await tx`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${refund}, 'CREDIT', 10, 90, 100, 3, now())`;
        await tx`update wallets set balance = 100, version = 3 where id = ${walletId}`;
      });
      await expectRejected(
        db.sql.begin(async (tx) => {
          const rollback = await insertTransaction(tx as unknown as SQL, walletId, {
            kind: 'ROLLBACK',
            status: 'PROCESSED',
            amount: '10.00',
            reference: 'bet-x',
            referenceId: betId,
          });
          await tx`insert into wallet_ledger_entries values (${randomUUID()}, ${walletId}, 'BRL', ${rollback}, 'CREDIT', 10, 100, 110, 4, now())`;
          await tx`update wallets set balance = 110, version = 4 where id = ${walletId}`;
        }),
        { errno: '23505', constraint: 'wager_transactions_single_reversal_uq' },
      );
    });
  });
});
