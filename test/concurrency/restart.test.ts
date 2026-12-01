import { describe, expect, it } from 'bun:test';
import { appEnv, spawnApp, type SpawnedApp } from '../support/app';
import { call, createWallet, inParallel, submit, wagerMessage, type WagerInput, type WalletBody } from '../support/api';
import { createTestDatabase, createTestQueues, uniqueSuffix, waitFor } from '../support/infra';
import { assertLedgerInvariants, countRows } from '../support/invariants';
import { waitForQuiescence } from '../support/quiescence';

describe('restarts and crashes under load', () => {
  it('instances killed (SIGKILL) and stopped (SIGTERM) mid-traffic, then restarted: the final state is consistent', async () => {
    const db = await createTestDatabase();
    const queues = await createTestQueues({ visibilityTimeoutSeconds: 3 });
    const env = (n: number) => appEnv(db, queues, { INSTANCE_ID: `node-${n}`, SQS_VISIBILITY_TIMEOUT_SECONDS: '3' });
    const live: SpawnedApp[] = await Promise.all([1, 2, 3].map((n) => spawnApp(env(n))));
    const all: SpawnedApp[] = [...live];
    try {
      const wallets: WalletBody[] = await Promise.all(Array.from({ length: 12 }, (_, index) => createWallet(live[index % 3]!.url, '500.00')));
      const tag = uniqueSuffix();
      const submitted: string[] = [];

      /** A provider that keeps retrying the same request (same key) until some instance answers. */
      const resilientSubmit = async (wallet: WalletBody, input: WagerInput, attempt = 0): Promise<void> => {
        const target = live[attempt % live.length];
        const response = target === undefined ? undefined : await submit(target.url, wallet, input).catch(() => undefined);
        if (response === undefined || response.status >= 500) {
          await Bun.sleep(50);
          return resilientSubmit(wallet, input, attempt + 1);
        }
      };

      const tasks: (() => Promise<unknown>)[] = [];
      wallets.forEach((wallet, w) => {
        for (let op = 0; op < 25; op += 1) {
          const input: WagerInput = { kind: op % 4 === 0 ? 'WIN' : 'BET', amount: '1.25', externalTransactionId: `${tag}-${w}-${op}` };
          submitted.push(input.externalTransactionId as string);
          tasks.push(op % 3 === 0 ? () => queues.sendWager(wagerMessage(wallet, input)) : () => resilientSubmit(wallet, input));
        }
        const bet = `${tag}-${w}-bet`;
        submitted.push(bet, `${bet}-refund`);
        tasks.push(() => queues.sendWager(wagerMessage(wallet, { kind: 'REFUND', amount: '3.00', referenceExternalTransactionId: bet, externalTransactionId: `${bet}-refund` })));
        tasks.push(() => resilientSubmit(wallet, { kind: 'BET', amount: '3.00', externalTransactionId: bet }));
      });
      tasks.sort(() => Math.random() - 0.5);

      const traffic = inParallel(tasks.length, 24, (index) => (tasks[index] as () => Promise<unknown>)());

      // Chaos while the traffic is flowing.
      await waitFor(async () => (await countRows(db.sql, 'wager_transactions')) > 60, { what: 'traffic to start' });
      const crashed = live.shift() as SpawnedApp;
      expect(await crashed.signal('SIGKILL')).toBe(137);
      await Bun.sleep(150);
      const stopped = live.shift() as SpawnedApp;
      expect(await stopped.signal('SIGTERM')).toBe(143);
      expect(stopped.logs.some((line) => line.includes('graceful shutdown completed'))).toBe(true);
      const replacements = await Promise.all([4, 5].map((n) => spawnApp(env(n))));
      live.push(...replacements);
      all.push(...replacements);

      await traffic;
      await waitForQuiescence(db, queues);

      // Every operation exists exactly once.
      const rows = await db.sql`select external_transaction_id from wager_transactions where external_transaction_id like ${`${tag}-%`}`;
      expect(rows.length).toBe(submitted.length);
      expect(new Set(rows.map((row: { external_transaction_id: string }) => row.external_transaction_id))).toEqual(new Set(submitted));
      const refunds = await db.sql`select status from wager_transactions where kind = 'REFUND' and external_transaction_id like ${`${tag}-%`}`;
      expect(refunds.every((row: { status: string }) => row.status === 'PROCESSED')).toBe(true);
      await assertLedgerInvariants(db.sql);

      // Full restart of the cluster: still consistent, nothing left behind.
      const exitCodes = await Promise.all(live.splice(0).map((instance) => instance.signal('SIGTERM')));
      expect(exitCodes.every((code) => code === 143)).toBe(true);
      const restarted = await Promise.all([6, 7, 8].map((n) => spawnApp(env(n))));
      live.push(...restarted);
      all.push(...restarted);
      await waitForQuiescence(db, queues);
      for (const wallet of wallets) {
        const report = await call<{ consistent: boolean }>(live[0]!.url, 'POST', `/wallets/${wallet.id}/reconciliation`);
        expect(report.body.consistent).toBe(true);
      }
      await assertLedgerInvariants(db.sql);
    } finally {
      await Promise.all(live.map((instance) => instance.signal('SIGTERM')));
      await queues.destroy();
      await db.drop();
    }
  });

  it('SIGTERM during consumption: in-flight messages finish, the rest goes back to the queue, nothing is lost or doubled', async () => {
    const db = await createTestDatabase();
    const queues = await createTestQueues({ visibilityTimeoutSeconds: 30 });
    const env = (n: number) => appEnv(db, queues, { INSTANCE_ID: `drain-${n}`, SQS_VISIBILITY_TIMEOUT_SECONDS: '30', SQS_POLLERS: '4' });
    let second: SpawnedApp | undefined;
    try {
      const first = await spawnApp(env(1));
      const wallets = await Promise.all(Array.from({ length: 10 }, () => createWallet(first.url, '1000.00')));
      const tag = uniqueSuffix();
      await inParallel(150, 30, (index) =>
        queues.sendWager(wagerMessage(wallets[index % 10]!, { kind: 'BET', amount: '1.00', externalTransactionId: `${tag}-${index}` })),
      );

      await waitFor(async () => (await countRows(db.sql, 'wager_transactions', `kind = 'BET'`)) > 10, { what: 'consumption to start' });
      expect(await first.signal('SIGTERM')).toBe(143);
      const drained = first.logs.find((line) => line.includes('sqs consumer stopped'));
      expect(drained).toContain('"drained":true');

      // Released messages are visible again immediately (not after the 30s timeout).
      second = await spawnApp(env(2));
      await waitForQuiescence(db, queues, 25_000);
      expect(await countRows(db.sql, 'wager_transactions', `kind = 'BET'`)).toBe(150);
      await assertLedgerInvariants(db.sql);
    } finally {
      await second?.signal('SIGTERM');
      await queues.destroy();
      await db.drop();
    }
  });
});
