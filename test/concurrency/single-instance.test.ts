import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { appEnv, startApp, type RunningApp } from '../support/app';
import { createWallet, inParallel, submit, type SubmissionBody } from '../support/api';
import { createTestDatabase, createTestQueues, uniqueSuffix, type TestDatabase, type TestQueues } from '../support/infra';
import { assertLedgerInvariants, countRows, walletBalance } from '../support/invariants';

/*
 * Real parallelism: every request below is in flight at the same time, each
 * one on its own pooled connection and its own PostgreSQL transaction.
 */
describe('concurrency on one instance', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let app: RunningApp;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
    app = await startApp(appEnv(db, queues, { DB_POOL_MAX: '40' }));
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await app.close();
    await queues.destroy();
    await db.drop();
  });

  it('the same BET sent 50 times in parallel debits exactly once', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => submit(app.url, wallet, { kind: 'BET', amount: '25.00', externalTransactionId: 'same-bet' })),
    );

    expect(new Set(responses.map((response) => response.status))).toEqual(new Set([201]));
    expect(new Set(responses.map((response) => response.body.transactionId)).size).toBe(1);
    expect(responses.filter((response) => !response.body.idempotentReplay)).toHaveLength(1);
    expect(responses.every((response) => response.body.balance?.amount === '75.00')).toBe(true);
    expect(await walletBalance(db.sql, wallet.id)).toBe('75.00');
    expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}' and direction = 'DEBIT'`)).toBe(1);
  });

  it('section 8: two 80.00 bets racing for 100.00 -> one PROCESSED, one REJECTED, 20.00 left (x25 wallets)', async () => {
    const wallets = await Promise.all(Array.from({ length: 25 }, () => createWallet(app.url, '100.00')));
    const results = await Promise.all(
      wallets.map(async (wallet) => {
        const [first, second] = await Promise.all([
          submit(app.url, wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `race-a-${wallet.id}` }),
          submit(app.url, wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `race-b-${wallet.id}` }),
        ]);
        return { wallet, outcomes: [first.body, second.body] as SubmissionBody[] };
      }),
    );

    for (const { wallet, outcomes } of results) {
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
      expect(outcomes.find((outcome) => outcome.status === 'REJECTED')?.failureCode).toBe('INSUFFICIENT_FUNDS');
      expect(await walletBalance(db.sql, wallet.id)).toBe('20.00');
      expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}' and direction = 'DEBIT'`)).toBe(1);
    }

    // Retries of both bets (any order, in parallel) change nothing.
    const retries = await Promise.all(
      results.flatMap(({ wallet }) => [
        submit(app.url, wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `race-a-${wallet.id}` }),
        submit(app.url, wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `race-b-${wallet.id}` }),
      ]),
    );
    expect(retries.every((retry) => retry.body.idempotentReplay)).toBe(true);
    for (const { wallet } of results) {
      expect(await walletBalance(db.sql, wallet.id)).toBe('20.00');
    }
  });

  it('a hot wallet under 200 concurrent mixed operations never goes negative and stays consistent', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const responses = await inParallel(200, 64, (index) => {
      const kind = index % 4 === 0 ? 'WIN' : 'BET';
      return submit(app.url, wallet, { kind, amount: kind === 'WIN' ? '3.00' : '1.50', externalTransactionId: `hot-${index}` });
    });
    expect(responses.every((response) => [201, 422].includes(response.status))).toBe(true);

    const processed = responses.filter((response) => response.body.status === 'PROCESSED');
    const [row] = await db.sql`select version from wallets where id = ${wallet.id}`;
    expect(Number(row?.version)).toBe(1 + processed.length);
    // Every answer reported a balance that some ledger entry actually produced.
    const ledgerBalances = new Set(
      (await db.sql`select balance_after::text as b from wallet_ledger_entries where wallet_id = ${wallet.id}`).map(
        (entry: { b: string }) => entry.b,
      ),
    );
    for (const response of processed) {
      expect(ledgerBalances.has(response.body.balance?.amount ?? '')).toBe(true);
    }
  });

  it('different wallets are processed in parallel without interfering', async () => {
    const wallets = await Promise.all(Array.from({ length: 40 }, () => createWallet(app.url, '10.00')));
    const tag = uniqueSuffix();
    await inParallel(wallets.length * 5, 64, (index) => {
      const wallet = wallets[index % wallets.length] as (typeof wallets)[number];
      return submit(app.url, wallet, { kind: 'BET', amount: '1.00', externalTransactionId: `p-${tag}-${index}` });
    });
    for (const wallet of wallets) {
      expect(await walletBalance(db.sql, wallet.id)).toBe('5.00');
    }
  });
});
