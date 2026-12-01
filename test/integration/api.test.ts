import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appEnv, startApp, type RunningApp } from '../support/app';
import { call, createWallet, submit, wagerPayload, type SubmissionBody, type WalletBody } from '../support/api';
import { createTestDatabase, createTestQueues, waitFor, type TestDatabase, type TestQueues } from '../support/infra';
import { assertLedgerInvariants, countRows } from '../support/invariants';

describe('HTTP API (real PostgreSQL + LocalStack)', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let app: RunningApp;
  let url: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
    app = await startApp(appEnv(db, queues));
    url = app.url;
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await app.close();
    await queues.destroy();
    await db.drop();
  });

  describe('wallets', () => {
    it('opens a funded wallet with an OPENING credit in the ledger', async () => {
      const wallet = await createWallet(url, '1000.00');
      expect(wallet).toMatchObject({ balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });

      const ledger = await call<{ items: { direction: string; walletVersion: number }[] }>(url, 'GET', `/wallets/${wallet.id}/ledger`);
      expect(ledger.body.items).toMatchObject([{ direction: 'CREDIT', walletVersion: 1 }]);
      expect(await countRows(db.sql, 'wager_transactions', `wallet_id = '${wallet.id}' and kind = 'OPENING'`)).toBe(1);
    });

    it('opens an empty wallet without ledger entries', async () => {
      const wallet = await createWallet(url, '0.00');
      expect(wallet.version).toBe(1);
      expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}'`)).toBe(0);
    });

    it('refuses a second wallet for the same player and currency, pointing at the first', async () => {
      const wallet = await createWallet(url, '10.00');
      const duplicate = await call(url, 'POST', '/wallets', {
        body: { playerId: wallet.playerId, initialBalance: { amount: '5.00', currency: 'BRL' } },
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body).toMatchObject({ error: { code: 'WALLET_ALREADY_EXISTS', details: { walletId: wallet.id } } });
      // Same player, other currency: allowed (the model is multi-currency).
      await createWallet(url, '5.00', 'USD', wallet.playerId);
    });

    it.each([
      [{ playerId: 'not-a-uuid', initialBalance: { amount: '1.00', currency: 'BRL' } }, 'VALIDATION_FAILED'],
      [{ playerId: randomUUID(), initialBalance: { amount: 10, currency: 'BRL' } }, 'VALIDATION_FAILED'],
      [{ playerId: randomUUID(), initialBalance: { amount: '-1.00', currency: 'BRL' } }, 'INVALID_MONEY'],
      [{ playerId: randomUUID(), initialBalance: { amount: '1.001', currency: 'BRL' } }, 'INVALID_MONEY'],
      [{ playerId: randomUUID(), initialBalance: { amount: '1.00', currency: 'real' } }, 'INVALID_MONEY'],
    ])('rejects invalid input %j with 400', async (body, code) => {
      const response = await call(url, 'POST', '/wallets', { body });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code, retryable: false } });
    });

    it('answers 404 for an unknown wallet and 400 for a malformed id', async () => {
      expect((await call(url, 'GET', `/wallets/${randomUUID()}`)).status).toBe(404);
      expect((await call(url, 'GET', '/wallets/123')).status).toBe(400);
    });
  });

  describe('idempotent submission', () => {
    let wallet: WalletBody;

    beforeAll(async () => {
      wallet = await createWallet(url, '1000.00');
    });

    it('applies a BET once and replays the original answer', async () => {
      const first = await submit(url, wallet, { kind: 'BET', amount: '25.00', externalTransactionId: 'transaction-123' });
      expect(first.status).toBe(201);
      expect(first.body).toEqual({
        transactionId: expect.any(String),
        status: 'PROCESSED',
        balance: { amount: '975.00', currency: 'BRL' },
        idempotentReplay: false,
      });
      expect(first.headers.get('idempotent-replayed')).toBe('false');

      const replay = await submit(url, wallet, { kind: 'BET', amount: '25.00', externalTransactionId: 'transaction-123' });
      expect(replay.status).toBe(201);
      expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
      expect(replay.headers.get('idempotent-replayed')).toBe('true');

      // Equivalent amount notation is the same payload ("25" == "25.00").
      const normalized = await submit(url, wallet, { kind: 'BET', amount: '25', externalTransactionId: 'transaction-123' });
      expect(normalized.body.idempotentReplay).toBe(true);
      expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}'`)).toBe(2);
    });

    it('treats the same key with a different payload as a conflict, not a replay', async () => {
      await submit(url, wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'conflict-1' });
      const conflict = await submit(url, wallet, { kind: 'BET', amount: '11.00', externalTransactionId: 'conflict-1' });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED', retryable: false } });
    });

    it('treats a new key for a known external id as a conflict', async () => {
      await submit(url, wallet, { kind: 'BET', amount: '1.00', externalTransactionId: 'ext-reused' });
      const conflict = await submit(url, wallet, { kind: 'BET', amount: '1.00', externalTransactionId: 'ext-reused' }, 'other-key');
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({ error: { code: 'EXTERNAL_TRANSACTION_ID_REUSED' } });
    });

    it('requires the Idempotency-Key header', async () => {
      const response = await call(url, 'POST', '/wagering/transactions', {
        body: wagerPayload(wallet, { kind: 'BET', amount: '1.00' }),
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    });

    it.each([
      [{ kind: 'OPENING' }, 'VALIDATION_FAILED'],
      [{ money: { amount: '1e2', currency: 'BRL' } }, 'INVALID_MONEY'],
      [{ money: { amount: 'NaN', currency: 'BRL' } }, 'INVALID_MONEY'],
      [{ money: { amount: '0.00', currency: 'BRL' } }, 'NON_POSITIVE_AMOUNT'],
      [{ kind: 'REFUND' }, 'REFERENCE_REQUIRED'],
      [{ referenceExternalTransactionId: 'x' }, 'REFERENCE_NOT_ALLOWED'],
      [{ walletId: 'nope' }, 'VALIDATION_FAILED'],
      [{ providerId: '_internal' }, 'VALIDATION_FAILED'],
    ])('rejects a malformed transaction %j with 400', async (patch, code) => {
      const body = { ...wagerPayload(wallet, { kind: 'BET', amount: '1.00' }), ...patch };
      const response = await call(url, 'POST', '/wagering/transactions', {
        body,
        headers: { 'Idempotency-Key': `k-${randomUUID()}` },
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code } });
    });

    it('points money errors at the field inside the payload', async () => {
      const response = await submit(url, wallet, { kind: 'BET', amount: '10.001' });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_MONEY', details: { field: 'money.amount' } } });
    });

    it('answers 422 for a transaction aimed at a wallet that does not exist', async () => {
      const response = await submit(url, { id: randomUUID(), playerId: wallet.playerId }, { kind: 'BET', amount: '1.00' });
      expect(response.status).toBe(422);
      expect(response.body).toMatchObject({ error: { code: 'WALLET_NOT_FOUND' } });
    });
  });

  describe('business rules', () => {
    it('rejects a BET without funds (422) and replays the rejection', async () => {
      const wallet = await createWallet(url, '50.00');
      const bet = await submit(url, wallet, { kind: 'BET', amount: '50.01', externalTransactionId: 'too-much' });
      expect(bet.status).toBe(422);
      expect(bet.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '50.00' } });
      const replay = await submit(url, wallet, { kind: 'BET', amount: '50.01', externalTransactionId: 'too-much' });
      expect(replay.status).toBe(422);
      expect(replay.body).toEqual({ ...bet.body, idempotentReplay: true });
    });

    it('rejects operations in another currency, reporting the balance in the wallet currency', async () => {
      const wallet = await createWallet(url, '50.00');
      const bet = await submit(url, wallet, { kind: 'BET', amount: '1.00', currency: 'USD' });
      expect(bet.status).toBe(422);
      expect(bet.body).toMatchObject({ failureCode: 'CURRENCY_MISMATCH', balance: { amount: '50.00', currency: 'BRL' } });
    });

    it('rejects a player that does not own the wallet', async () => {
      const wallet = await createWallet(url, '50.00');
      const bet = await submit(url, wallet, { kind: 'BET', amount: '1.00', playerId: randomUUID() });
      expect(bet.body).toMatchObject({ status: 'REJECTED', failureCode: 'WALLET_PLAYER_MISMATCH' });
    });

    it('settles WIN and LOSS against the BET of the round; LOSS moves nothing', async () => {
      const wallet = await createWallet(url, '100.00');
      await submit(url, wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'b1', roundId: 'r1' });
      const win = await submit(url, wallet, { kind: 'WIN', amount: '35.50', referenceExternalTransactionId: 'b1', roundId: 'r1' });
      expect(win.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '125.50' } });

      await submit(url, wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'b2', roundId: 'r2' });
      const loss = await submit(url, wallet, { kind: 'LOSS', amount: '0.00', referenceExternalTransactionId: 'b2', roundId: 'r2' });
      expect(loss.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '115.50' } });
      const [row] = await db.sql`select version from wallets where id = ${wallet.id}`;
      expect(Number(row?.version)).toBe(4);
      expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}'`)).toBe(4);
    });

    it('refunds a BET once; a later ROLLBACK of the same BET is refused', async () => {
      const wallet = await createWallet(url, '100.00');
      await submit(url, wallet, { kind: 'BET', amount: '40.00', externalTransactionId: 'bet-r' });
      const refund = await submit(url, wallet, { kind: 'REFUND', amount: '40.00', referenceExternalTransactionId: 'bet-r' });
      expect(refund.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' } });

      const again = await submit(url, wallet, { kind: 'REFUND', amount: '40.00', referenceExternalTransactionId: 'bet-r' });
      expect(again.body).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' });
      const rollback = await submit(url, wallet, { kind: 'ROLLBACK', amount: '40.00', referenceExternalTransactionId: 'bet-r' });
      expect(rollback.body).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' });
    });

    it('enforces reference kind, amount and scope', async () => {
      const wallet = await createWallet(url, '100.00');
      await submit(url, wallet, { kind: 'BET', amount: '20.00', externalTransactionId: 'bet-s', roundId: 'round-A' });
      await submit(url, wallet, { kind: 'WIN', amount: '5.00', externalTransactionId: 'win-s', roundId: 'round-A' });

      const refundOfWin = await submit(url, wallet, { kind: 'REFUND', amount: '5.00', referenceExternalTransactionId: 'win-s', roundId: 'round-A' });
      expect(refundOfWin.body.failureCode).toBe('REFERENCE_KIND_NOT_ALLOWED');
      const partial = await submit(url, wallet, { kind: 'REFUND', amount: '19.99', referenceExternalTransactionId: 'bet-s', roundId: 'round-A' });
      expect(partial.body.failureCode).toBe('REFERENCE_AMOUNT_MISMATCH');
      const otherRound = await submit(url, wallet, { kind: 'ROLLBACK', amount: '20.00', referenceExternalTransactionId: 'bet-s', roundId: 'round-B' });
      expect(otherRound.body.failureCode).toBe('REFERENCE_SCOPE_MISMATCH');
      const otherProvider = await submit(url, wallet, {
        kind: 'ROLLBACK',
        amount: '20.00',
        providerId: 'provider-z',
        referenceExternalTransactionId: 'bet-s',
        roundId: 'round-A',
      });
      // Resolved per provider: provider-z has no "bet-s", so it waits for it.
      expect(otherProvider.status).toBe(202);
    });

    it('rejects a ROLLBACK of a WIN already spent with its own failure code', async () => {
      const wallet = await createWallet(url, '0.00');
      await submit(url, wallet, { kind: 'WIN', amount: '30.00', externalTransactionId: 'win-spent' });
      await submit(url, wallet, { kind: 'BET', amount: '25.00' });
      const rollback = await submit(url, wallet, { kind: 'ROLLBACK', amount: '30.00', referenceExternalTransactionId: 'win-spent' });
      expect(rollback.status).toBe(422);
      expect(rollback.body).toMatchObject({ failureCode: 'REVERSAL_INSUFFICIENT_FUNDS', balance: { amount: '5.00' } });
    });
  });

  describe('out-of-order references', () => {
    it('accepts a ROLLBACK that arrives before its BET (202) and settles it when the BET lands', async () => {
      const wallet = await createWallet(url, '100.00');
      const rollback = await submit(url, wallet, { kind: 'ROLLBACK', amount: '30.00', externalTransactionId: 'rb-early', referenceExternalTransactionId: 'bet-late' });
      expect(rollback.status).toBe(202);
      expect(rollback.body).toMatchObject({ status: 'PENDING_REFERENCE' });

      await submit(url, wallet, { kind: 'BET', amount: '30.00', externalTransactionId: 'bet-late' });
      const settled = await waitFor(async () => {
        const response = await call<{ status: string; balance: { amount: string } }>(url, 'GET', `/wagering/transactions/${rollback.body.transactionId}`);
        return response.body.status === 'PROCESSED' ? response.body : undefined;
      }, { what: 'the ROLLBACK to settle' });
      expect(settled.balance.amount).toBe('100.00');

      // A replay now returns the settled result.
      const replay = await submit(url, wallet, { kind: 'ROLLBACK', amount: '30.00', externalTransactionId: 'rb-early', referenceExternalTransactionId: 'bet-late' });
      expect(replay.status).toBe(201);
      expect(replay.body).toMatchObject({ status: 'PROCESSED', idempotentReplay: true });
    });

    it('gives up with REFERENCE_NOT_FOUND when the reference never arrives', async () => {
      const wallet = await createWallet(url, '100.00');
      const refund = await submit(url, wallet, { kind: 'REFUND', amount: '30.00', referenceExternalTransactionId: 'ghost' });
      expect(refund.status).toBe(202);
      const final = await waitFor(async () => {
        const response = await call<{ status: string; failureCode: string; referenceAttempts: number }>(url, 'GET', `/wagering/transactions/${refund.body.transactionId}`);
        return response.body.status === 'REJECTED' ? response.body : undefined;
      }, { what: 'the REFUND to be rejected', timeoutMs: 20_000 });
      expect(final).toMatchObject({ failureCode: 'REFERENCE_NOT_FOUND', referenceAttempts: 3 });
    });
  });

  describe('queries', () => {
    it('finds a transaction by internal id and by provider id', async () => {
      const wallet = await createWallet(url, '10.00');
      const bet = await submit(url, wallet, { kind: 'BET', amount: '1.00', externalTransactionId: 'find-me' });
      const byId = await call(url, 'GET', `/wagering/transactions/${bet.body.transactionId}`);
      const byExternal = await call(url, 'GET', '/providers/provider-a/wagering/transactions/find-me');
      expect(byId.status).toBe(200);
      expect(byExternal.body).toEqual(byId.body);
      expect(byId.body).toMatchObject({ kind: 'BET', status: 'PROCESSED', money: { amount: '1.00', currency: 'BRL' } });
      expect((await call(url, 'GET', `/wagering/transactions/${randomUUID()}`)).status).toBe(404);
      expect((await call(url, 'GET', '/providers/provider-a/wagering/transactions/missing')).status).toBe(404);
    });

    it('pages the ledger with a stable, opaque cursor', async () => {
      const wallet = await createWallet(url, '100.00');
      for (let index = 0; index < 6; index += 1) {
        await submit(url, wallet, { kind: index % 2 === 0 ? 'BET' : 'WIN', amount: '1.00' });
      }
      const versions: number[] = [];
      let cursor: string | null = null;
      do {
        const page: { status: number; body: { items: { walletVersion: number }[]; nextCursor: string | null } } = await call(
          url,
          'GET',
          `/wallets/${wallet.id}/ledger?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`,
        );
        expect(page.status).toBe(200);
        versions.push(...page.body.items.map((item) => item.walletVersion));
        // New entries appended meanwhile never shift pages already handed out.
        if (cursor === null) await submit(url, wallet, { kind: 'WIN', amount: '1.00' });
        cursor = page.body.nextCursor;
      } while (cursor !== null);
      expect(versions).toEqual([7, 6, 5, 4, 3, 2, 1]);

      const other = await createWallet(url, '1.00');
      const stolenCursor = (await call<{ nextCursor: string }>(url, 'GET', `/wallets/${wallet.id}/ledger?limit=1`)).body.nextCursor;
      expect((await call(url, 'GET', `/wallets/${other.id}/ledger?cursor=${stolenCursor}`)).status).toBe(400);
      expect((await call(url, 'GET', `/wallets/${wallet.id}/ledger?cursor=garbage`)).status).toBe(400);
    });
  });

  describe('reconciliation', () => {
    it('confirms a consistent wallet', async () => {
      const wallet = await createWallet(url, '975.00');
      await submit(url, wallet, { kind: 'BET', amount: '0.10' });
      await submit(url, wallet, { kind: 'WIN', amount: '0.20' });
      const report = await call(url, 'POST', `/wallets/${wallet.id}/reconciliation`);
      expect(report.status).toBe(200);
      expect(report.body).toMatchObject({
        walletId: wallet.id,
        storedBalance: { amount: '975.10', currency: 'BRL' },
        calculatedBalance: { amount: '975.10', currency: 'BRL' },
        difference: { amount: '0.00', currency: 'BRL' },
        consistent: true,
        checkedEntries: 3,
        chainBreaks: 0,
      });
    });

    it('reports (and does not fix) a divergence planted behind the schema guards', async () => {
      const isolated = await createTestDatabase();
      const isolatedApp = await startApp(appEnv(isolated, queues, { APP_ROLES: 'api' }));
      try {
        const wallet = await createWallet(isolatedApp.url, '100.00');
        // Superuser-only escape hatch: disables triggers for this session to simulate corruption.
        await isolated.sql.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update wallets set balance = balance + 1 where id = ${wallet.id}`;
        });
        const report = await call(isolatedApp.url, 'POST', `/wallets/${wallet.id}/reconciliation`);
        expect(report.status).toBe(200);
        expect(report.body).toMatchObject({
          consistent: false,
          storedBalance: { amount: '101.00' },
          calculatedBalance: { amount: '100.00' },
          difference: { amount: '1.00' },
        });
        const [row] = await isolated.sql`select balance::text from wallets where id = ${wallet.id}`;
        expect(row?.balance).toBe('101.00');
        const metrics = await (await fetch(`${isolatedApp.url}/metrics`)).text();
        expect(metrics).toMatch(/wagering_reconciliation_divergences_total\{[^}]*\} 1/);
      } finally {
        await isolatedApp.close();
        await isolated.drop();
      }
    });
  });

  describe('operations', () => {
    it('exposes liveness, readiness and metrics without authentication', async () => {
      expect((await call(url, 'GET', '/health/live')).body).toMatchObject({ status: 'alive' });
      const ready = await call(url, 'GET', '/health/ready');
      expect(ready.status).toBe(200);
      expect(ready.body).toMatchObject({ status: 'ready', checks: { database: { status: 'up' }, sqs: { status: 'up' } } });
      const metrics = await (await fetch(`${url}/metrics`)).text();
      for (const name of [
        'wagering_transactions_total',
        'wagering_idempotent_replays_total',
        'wagering_idempotency_conflicts_total',
        'wagering_processing_duration_seconds',
        'outbox_published_total',
      ]) {
        expect(metrics).toContain(name);
      }
    });

    it('propagates the caller correlation id into responses and errors', async () => {
      const response = await call(url, 'GET', `/wallets/${randomUUID()}`, { headers: { 'X-Correlation-Id': 'corr-42' } });
      expect(response.headers.get('x-correlation-id')).toBe('corr-42');
      expect(response.body).toMatchObject({ correlationId: 'corr-42', error: { code: 'WALLET_NOT_FOUND' } });
    });
  });

  it('keeps every submission answer consistent with the ledger', async () => {
    const wallet = await createWallet(url, '10.00');
    const responses: SubmissionBody[] = [];
    for (const amount of ['3.33', '3.33', '3.34', '0.01']) {
      responses.push((await submit(url, wallet, { kind: 'BET', amount })).body);
    }
    expect(responses.map((response) => response.status)).toEqual(['PROCESSED', 'PROCESSED', 'PROCESSED', 'REJECTED']);
    expect(responses.at(-1)?.balance?.amount).toBe('0.00');
  });
});
