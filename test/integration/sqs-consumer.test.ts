import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appEnv, startApp, type RunningApp } from '../support/app';
import { call, createWallet, submit, wagerMessage, type WalletBody } from '../support/api';
import { createTestDatabase, createTestQueues, waitFor, type TestDatabase, type TestQueues } from '../support/infra';
import { assertLedgerInvariants, countRows, walletBalance } from '../support/invariants';

/** Status of a transaction looked up through the API, once it exists. */
async function transactionStatus(url: string, externalId: string, providerId = 'provider-a') {
  const response = await call<{ status: string; failureCode: string | null }>(
    url,
    'GET',
    `/providers/${providerId}/wagering/transactions/${externalId}`,
  );
  return response.status === 200 ? response.body : undefined;
}

describe('SQS consumer (LocalStack)', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let app: RunningApp;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
    app = await startApp(appEnv(db, queues));
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await app.close();
    await queues.destroy();
    await db.drop();
  });

  async function drained() {
    await waitFor(async () => {
      const depth = await queues.depth('wager');
      return depth.visible === 0 && depth.inFlight === 0;
    }, { what: 'the wager queue to drain' });
  }

  it('processes a message through the shared use case and acks it after the commit', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const message = wagerMessage(wallet, { kind: 'BET', amount: '25.00', externalTransactionId: 'sqs-bet-1' });
    await queues.sendWager(message);

    const settled = await waitFor(() => transactionStatus(app.url, 'sqs-bet-1'), { what: 'the BET' });
    expect(settled.status).toBe('PROCESSED');
    await drained();
    expect(await walletBalance(db.sql, wallet.id)).toBe('75.00');
    expect(await countRows(db.sql, 'inbox_messages', `message_id = '${message.messageId}' and processed_at is not null`)).toBe(1);
    const [tx] = await db.sql`select source from wager_transactions where external_transaction_id = 'sqs-bet-1'`;
    expect(tx?.source).toBe('sqs');
  });

  it('deduplicates redeliveries of the same messageId through the inbox', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const message = wagerMessage(wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'sqs-dup' });
    // Distinct broker dedup ids: the broker delivers both, only the inbox can tell.
    await queues.sendWager(message, { deduplicationId: 'copy-1' });
    await queues.sendWager(message, { deduplicationId: 'copy-2' });
    await queues.sendWager(message, { deduplicationId: 'copy-3' });
    await drained();

    expect(await walletBalance(db.sql, wallet.id)).toBe('90.00');
    expect(await countRows(db.sql, 'wager_transactions', `external_transaction_id = 'sqs-dup'`)).toBe(1);
    const metrics = await (await fetch(`${app.url}/metrics`)).text();
    expect(metrics).toMatch(/wagering_inbox_duplicates_total\{[^}]*\} 2/);
  });

  it('turns the same operation sent under a new messageId (or over HTTP) into a replay', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const http = await submit(app.url, wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'both-ways' });
    expect(http.status).toBe(201);
    await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'both-ways' }));
    await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'both-ways' }));
    await drained();
    expect(await walletBalance(db.sql, wallet.id)).toBe('90.00');
    expect(await countRows(db.sql, 'inbox_messages')).toBeGreaterThan(0);
  });

  it('acks business rejections (they are terminal outcomes, not failures)', async () => {
    const wallet = await createWallet(app.url, '5.00');
    await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '50.00', externalTransactionId: 'sqs-broke' }));
    const settled = await waitFor(() => transactionStatus(app.url, 'sqs-broke'), { what: 'the rejection' });
    expect(settled).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });
    await drained();
  });

  it('keeps FIFO order inside a message group (BET then its ROLLBACK)', async () => {
    const wallet = await createWallet(app.url, '100.00');
    await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '60.00', externalTransactionId: 'fifo-bet' }));
    await queues.sendWager(
      wagerMessage(wallet, { kind: 'ROLLBACK', amount: '60.00', externalTransactionId: 'fifo-rb', referenceExternalTransactionId: 'fifo-bet' }),
    );
    const rollback = await waitFor(async () => {
      const status = await transactionStatus(app.url, 'fifo-rb');
      return status?.status === 'PROCESSED' ? status : undefined;
    }, { what: 'the ROLLBACK' });
    expect(rollback.status).toBe('PROCESSED');
    // Processed in order, so it never had to wait for its reference.
    const [row] = await db.sql`select reference_attempts from wager_transactions where external_transaction_id = 'fifo-rb'`;
    expect(row?.reference_attempts).toBe(0);
    expect(await walletBalance(db.sql, wallet.id)).toBe('100.00');
  });

  describe('dead letters', () => {
    let wallet: WalletBody;

    beforeAll(async () => {
      wallet = await createWallet(app.url, '100.00');
    });

    async function deadLetterReasons() {
      const messages = await queues.receiveAll('dlq', { quietMs: 2_000 });
      return messages.map((message) => message.MessageAttributes?.['deadLetterReason']?.StringValue);
    }

    it('moves malformed, conflicting and unprocessable messages to the DLQ with a reason', async () => {
      await queues.sendWager('{not json', { groupId: 'poison', deduplicationId: 'poison-1' });
      await queues.sendWager({ messageId: 'm-bad', type: 'Unknown', data: {} }, { groupId: 'poison', deduplicationId: 'poison-2' });
      await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '1e3' }));

      const opening = wagerMessage(wallet, { kind: 'BET', amount: '1.00' });
      await queues.sendWager({ ...opening, data: { ...opening.data, kind: 'OPENING' } });

      await submit(app.url, wallet, { kind: 'BET', amount: '1.00', externalTransactionId: 'sqs-conflict' });
      await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '2.00', externalTransactionId: 'sqs-conflict' }));

      await queues.sendWager(wagerMessage({ id: randomUUID(), playerId: wallet.playerId }, { kind: 'BET', amount: '1.00' }));

      await drained();
      const reasons = await deadLetterReasons();
      expect(reasons.sort()).toEqual(
        ['INVALID_MESSAGE', 'INVALID_MESSAGE', 'INVALID_MONEY', 'INVALID_MESSAGE', 'IDEMPOTENCY_KEY_REUSED', 'WALLET_NOT_FOUND'].sort(),
      );
      expect(await walletBalance(db.sql, wallet.id)).toBe('99.00');
    });
  });
});

describe('SQS consumer retries (fault injection)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await db.drop();
  });

  it('retries a transient failure with backoff and processes the message once it recovers', async () => {
    const queues = await createTestQueues();
    const app = await startApp(appEnv(db, queues, { FAULT_INJECTION: 'consumer:transient-failure-once' }));
    try {
      const wallet = await createWallet(app.url, '100.00');
      const startedAt = Date.now();
      await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'flaky' }));
      const settled = await waitFor(() => transactionStatus(app.url, 'flaky'), { what: 'the retried BET' });
      expect(settled.status).toBe('PROCESSED');
      // First delivery failed and was hidden for ~1s (backoff) before the second one.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(800);
      expect(await walletBalance(db.sql, wallet.id)).toBe('90.00');
      const metrics = await (await fetch(`${app.url}/metrics`)).text();
      expect(metrics).toMatch(/sqs_messages_total\{[^}]*outcome="retried"[^}]*\} 1/);
    } finally {
      await app.close();
      await queues.destroy();
    }
  });

  it('dead-letters a message whose transient failures exhaust SQS_MAX_ATTEMPTS, leaving no effect', async () => {
    const queues = await createTestQueues();
    const app = await startApp(appEnv(db, queues, { FAULT_INJECTION: 'consumer:transient-failure', SQS_MAX_ATTEMPTS: '3' }));
    try {
      const wallet = await createWallet(app.url, '100.00');
      await queues.sendWager(wagerMessage(wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'doomed' }));
      const [deadLetter] = await waitFor(async () => {
        const messages = await queues.receiveAll('dlq', { quietMs: 500, maxWaitMs: 2_000 });
        return messages.length > 0 ? messages : undefined;
      }, { what: 'the dead letter', timeoutMs: 20_000 });
      expect(deadLetter?.MessageAttributes?.['deadLetterReason']?.StringValue).toBe('RETRIES_EXHAUSTED');
      expect(deadLetter?.MessageAttributes?.['receiveCount']?.StringValue).toBe('3');
      expect(await transactionStatus(app.url, 'doomed')).toBeUndefined();
      expect(await walletBalance(db.sql, wallet.id)).toBe('100.00');
    } finally {
      await app.close();
      await queues.destroy();
    }
  });
});
