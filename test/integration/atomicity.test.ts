import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { appEnv, startApp, type RunningApp } from '../support/app';
import { call, createWallet, submit, wagerMessage } from '../support/api';
import { createTestDatabase, createTestQueues, waitFor, type TestDatabase, type TestQueues } from '../support/infra';
import { assertLedgerInvariants, countRows, walletBalance } from '../support/invariants';

/*
 * Wallet, ledger, transaction, inbox and outbox are written in one SQL
 * transaction. To prove it, a test-only trigger makes the very last write of
 * a settlement (the WalletBalanceChanged outbox row) fail, after the wallet
 * update and the ledger insert already ran inside the same transaction.
 */
describe('atomicity of a settlement', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let app: RunningApp;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
    app = await startApp(appEnv(db, queues));
    await db.sql.unsafe(`
      create function test_fail_balance_events() returns trigger language plpgsql as $$
      begin
        if new.event_type = 'WalletBalanceChanged' and (new.payload -> 'data' ->> 'walletVersion')::int > 1 then
          raise exception 'injected failure' using errcode = 'XX000';
        end if;
        return new;
      end;
      $$;
      create trigger test_fail_balance_events before insert on outbox_messages
        for each row execute function test_fail_balance_events();
    `);
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await app.close();
    await queues.destroy();
    await db.drop();
  });

  it('HTTP: nothing of the failed settlement survives; the failure itself is recorded as FAILED', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const outboxBefore = await countRows(db.sql, 'outbox_messages');

    const bet = await submit(app.url, wallet, { kind: 'BET', amount: '40.00', externalTransactionId: 'atomic-1' });
    expect(bet.status).toBe(500);
    expect(bet.body).toMatchObject({ status: 'FAILED', failureCode: 'PROCESSING_FAILED', idempotentReplay: false });

    // The balance change and its ledger entry were rolled back with the rest.
    expect(await walletBalance(db.sql, wallet.id)).toBe('100.00');
    const [walletRow] = await db.sql`select version from wallets where id = ${wallet.id}`;
    expect(Number(walletRow?.version)).toBe(1);
    expect(await countRows(db.sql, 'wallet_ledger_entries', `wallet_id = '${wallet.id}'`)).toBe(1);
    // Only the audit record of the failure and its event were committed (separately).
    const events = await db.sql`select event_type from outbox_messages order by seq offset ${outboxBefore}`;
    expect(events.map((row: { event_type: string }) => row.event_type)).toEqual(['WagerTransactionFailed']);

    // FAILED is terminal: the replay returns the same answer.
    const replay = await submit(app.url, wallet, { kind: 'BET', amount: '40.00', externalTransactionId: 'atomic-1' });
    expect(replay.status).toBe(500);
    expect(replay.body).toEqual({ ...bet.body, idempotentReplay: true });
  });

  it('SQS: the inbox record rolls back with the failed settlement, the message is dead-lettered', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const message = wagerMessage(wallet, { kind: 'BET', amount: '40.00', externalTransactionId: 'atomic-2' });
    await queues.sendWager(message);

    const [deadLetter] = await waitFor(async () => {
      const messages = await queues.receiveAll('dlq', { quietMs: 500, maxWaitMs: 2_000 });
      return messages.length > 0 ? messages : undefined;
    }, { what: 'the dead letter' });
    expect(deadLetter?.MessageAttributes?.['deadLetterReason']?.StringValue).toBe('PROCESSING_FAILED');
    expect(await walletBalance(db.sql, wallet.id)).toBe('100.00');

    const status = await call<{ status: string }>(app.url, 'GET', '/providers/provider-a/wagering/transactions/atomic-2');
    expect(status.body.status).toBe('FAILED');
    // The inbox row that exists belongs to the failure record, written in its own transaction.
    expect(await countRows(db.sql, 'inbox_messages', `message_id = '${message.messageId}'`)).toBe(1);
  });

  it('a settlement that does not touch the failing write still commits normally', async () => {
    const wallet = await createWallet(app.url, '100.00');
    const loss = await submit(app.url, wallet, { kind: 'LOSS', amount: '0.00' });
    expect(loss.status).toBe(201);
    const rejected = await submit(app.url, wallet, { kind: 'BET', amount: '500.00' });
    expect(rejected.status).toBe(422);
  });
});
