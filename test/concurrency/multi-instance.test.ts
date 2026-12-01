import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { appEnv, spawnApp, type SpawnedApp } from '../support/app';
import { call, createWallet, inParallel, submit, wagerMessage, type WalletBody } from '../support/api';
import { createTestDatabase, createTestQueues, uniqueSuffix, type TestDatabase, type TestQueues } from '../support/infra';
import { waitForQuiescence } from '../support/quiescence';
import { assertLedgerInvariants, countRows, walletBalance } from '../support/invariants';

async function metricSum(instance: SpawnedApp, pattern: RegExp): Promise<number> {
  const text = await (await fetch(`${instance.url}/metrics`)).text();
  return text
    .split('\n')
    .filter((line) => pattern.test(line))
    .reduce((sum, line) => sum + Number(line.split(' ').at(-1)), 0);
}

describe('three instances in separate processes', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let instances: SpawnedApp[];
  const urls = () => instances.map((instance) => instance.url);
  const pick = (index: number) => urls()[index % instances.length] as string;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
    instances = await Promise.all([1, 2, 3].map((n) => spawnApp(appEnv(db, queues, { INSTANCE_ID: `instance-${n}` }))));
  });

  afterAll(async () => {
    const codes = await Promise.all(instances.map((instance) => instance.signal('SIGTERM')));
    expect(codes.every((code) => code === 143)).toBe(true);
    await assertLedgerInvariants(db.sql);
    await queues.destroy();
    await db.drop();
  });

  it('the same BET sent 50 times, spread over the 3 instances, debits once', async () => {
    const wallet = await createWallet(pick(0), '100.00');
    const responses = await inParallel(50, 50, (index) =>
      submit(pick(index), wallet, { kind: 'BET', amount: '30.00', externalTransactionId: 'cluster-bet' }),
    );
    expect(new Set(responses.map((response) => `${response.status}:${response.body.transactionId}`)).size).toBe(1);
    expect(responses.filter((response) => !response.body.idempotentReplay)).toHaveLength(1);
    expect(await walletBalance(db.sql, wallet.id)).toBe('70.00');
  });

  it('section 8 across instances: the two 80.00 bets land on different processes (x20 wallets)', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, (_, index) => createWallet(pick(index), '100.00')));
    await Promise.all(
      wallets.map((wallet, index) =>
        Promise.all([
          submit(pick(index), wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `x-a-${wallet.id}` }),
          submit(pick(index + 1), wallet, { kind: 'BET', amount: '80.00', externalTransactionId: `x-b-${wallet.id}` }),
        ]),
      ),
    );
    for (const wallet of wallets) {
      expect(await walletBalance(db.sql, wallet.id)).toBe('20.00');
      const statuses = await db.sql`select status, failure_code from wager_transactions where wallet_id = ${wallet.id} and kind = 'BET' order by status`;
      expect(statuses).toEqual([
        { status: 'PROCESSED', failure_code: null },
        { status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' },
      ]);
    }
  });

  it('mixed HTTP + SQS traffic with duplicates and out-of-order reversals converges to a consistent ledger', async () => {
    const tag = uniqueSuffix();
    const wallets: WalletBody[] = await Promise.all(Array.from({ length: 10 }, (_, index) => createWallet(pick(index), '1000.00')));
    const expected = new Map<string, number>(wallets.map((wallet) => [wallet.id, 0]));

    const tasks: (() => Promise<unknown>)[] = [];
    wallets.forEach((wallet, w) => {
      for (let op = 0; op < 20; op += 1) {
        const externalTransactionId = `${tag}-${w}-${op}`;
        const input = { kind: op % 5 === 0 ? ('WIN' as const) : ('BET' as const), amount: '2.50', externalTransactionId };
        expected.set(wallet.id, (expected.get(wallet.id) ?? 0) + 1);
        if (op % 2 === 0) {
          // HTTP, sent twice to two different instances.
          tasks.push(() => submit(pick(op), wallet, input));
          tasks.push(() => submit(pick(op + 1), wallet, input));
        } else {
          // SQS, the same message delivered twice (distinct broker dedup ids).
          const message = wagerMessage(wallet, input);
          tasks.push(() => queues.sendWager(message, { deduplicationId: `${message.messageId}-1` }));
          tasks.push(() => queues.sendWager(message, { deduplicationId: `${message.messageId}-2` }));
        }
      }
      // A ROLLBACK through the queue racing the HTTP BET it refers to.
      const betId = `${tag}-${w}-late-bet`;
      expected.set(wallet.id, (expected.get(wallet.id) ?? 0) + 2);
      tasks.push(() =>
        queues.sendWager(wagerMessage(wallet, { kind: 'ROLLBACK', amount: '5.00', referenceExternalTransactionId: betId, externalTransactionId: `${betId}-rb` })),
      );
      tasks.push(() => submit(pick(w + 2), wallet, { kind: 'BET', amount: '5.00', externalTransactionId: betId }));
    });

    // Shuffled and fired concurrently.
    tasks.sort(() => Math.random() - 0.5);
    await inParallel(tasks.length, 48, (index) => (tasks[index] as () => Promise<unknown>)());
    await waitForQuiescence(db, queues);

    for (const wallet of wallets) {
      const [row] = await db.sql`select count(*)::int as count from wager_transactions where wallet_id = ${wallet.id} and kind <> 'OPENING'`;
      expect(row?.count).toBe(expected.get(wallet.id));
      const report = await call<{ consistent: boolean }>(pick(0), 'POST', `/wallets/${wallet.id}/reconciliation`);
      expect(report.body.consistent).toBe(true);
    }
    const rollbacks = await db.sql`select status from wager_transactions where kind = 'ROLLBACK' and external_transaction_id like ${`${tag}-%`}`;
    expect(rollbacks.every((row: { status: string }) => row.status === 'PROCESSED')).toBe(true);

    // Every instance took part in consuming the queue.
    const consumed = await Promise.all(instances.map((instance) => metricSum(instance, /^sqs_messages_total\{.*outcome="(acked|duplicate)"/)));
    expect(consumed.every((count) => count > 0)).toBe(true);
  });
});

describe('a worker killed after the commit and before the ack', () => {
  it('leaves the message to be redelivered, and the inbox turns the redelivery into a no-op', async () => {
    const db = await createTestDatabase();
    const queues = await createTestQueues({ visibilityTimeoutSeconds: 3 });
    try {
      // Only the faulty worker consumes at first.
      const faulty = await spawnApp(appEnv(db, queues, { FAULT_INJECTION: 'consumer:crash-after-commit', SQS_VISIBILITY_TIMEOUT_SECONDS: '3' }));
      const wallet = await createWallet(faulty.url, '100.00');
      const message = wagerMessage(wallet, { kind: 'BET', amount: '40.00', externalTransactionId: 'crash-bet' });
      await queues.sendWager(message);

      expect(await faulty.exited).toBe(137); // SIGKILL: committed, never acked
      expect(faulty.logs.some((line) => line.includes('fault injection: killing the process'))).toBe(true);
      expect(await walletBalance(db.sql, wallet.id)).toBe('60.00');
      expect(await queues.depth('wager')).toMatchObject({ inFlight: 1 });

      const healthy = await spawnApp(appEnv(db, queues, { SQS_VISIBILITY_TIMEOUT_SECONDS: '3' }));
      try {
        await waitForQuiescence(db, queues);
        expect(await walletBalance(db.sql, wallet.id)).toBe('60.00');
        expect(await countRows(db.sql, 'wager_transactions', `external_transaction_id = 'crash-bet'`)).toBe(1);
        expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}' and direction = 'DEBIT'`)).toBe(1);
        expect(await metricSum(healthy, /^wagering_inbox_duplicates_total/)).toBe(1);
      } finally {
        await healthy.signal('SIGTERM');
      }
      await assertLedgerInvariants(db.sql);
    } finally {
      await queues.destroy();
      await db.drop();
    }
  });
});
