import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { RelayOutboxUseCase } from '../../src/application/messaging/relay-outbox.use-case';
import { NOOP_METRICS } from '../../src/application/ports/metrics';
import { EVENT_PUBLISHER, type AppLogger, type EventPublisher, type PublishReport } from '../../src/application/ports/system';
import { UNIT_OF_WORK, type UnitOfWork } from '../../src/application/ports/unit-of-work';
import type { OutboxMessage } from '../../src/domain/messaging/outbox-message';
import { SystemClock } from '../../src/infrastructure/system';
import { appEnv, spawnApp, startApp, type RunningApp } from '../support/app';
import { createWallet, submit } from '../support/api';
import { BalanceProjector } from '../support/event-projector';
import { createTestDatabase, createTestQueues, waitFor, type TestDatabase, type TestQueues } from '../support/infra';
import { assertLedgerInvariants, countRows } from '../support/invariants';

const silent: AppLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

type Envelope = {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  occurredAt: string;
  version: number;
  data: Record<string, unknown>;
};

const parse = (body: string | undefined) => JSON.parse(body ?? '{}') as Envelope;

/** Wraps the real SQS publisher and records which ids each relay published. */
class RecordingPublisher implements EventPublisher {
  readonly published: string[] = [];

  constructor(private readonly inner: EventPublisher) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishReport> {
    const report = await this.inner.publish(messages);
    this.published.push(...report.published);
    return report;
  }
}

describe('transactional outbox', () => {
  let db: TestDatabase;
  let queues: TestQueues;
  let app: RunningApp;

  beforeAll(async () => {
    db = await createTestDatabase();
    queues = await createTestQueues();
  });

  afterAll(async () => {
    await assertLedgerInvariants(db.sql);
    await queues.destroy();
    await db.drop();
  });

  it('publishes one event per outcome, after the commit, with a stable envelope', async () => {
    app = await startApp(appEnv(db, queues));
    try {
      const wallet = await createWallet(app.url, '100.00');
      await submit(app.url, wallet, { kind: 'BET', amount: '10.00', externalTransactionId: 'e-bet', roundId: 'r' });
      await submit(app.url, wallet, { kind: 'LOSS', amount: '0.00', referenceExternalTransactionId: 'e-bet', roundId: 'r' });
      await submit(app.url, wallet, { kind: 'BET', amount: '999.00' });
      const refund = await submit(app.url, wallet, { kind: 'REFUND', amount: '1.00', referenceExternalTransactionId: 'never' });
      // The reference never arrives: after the configured attempts it is rejected, and that is announced too.
      await waitFor(async () => {
        const [row] = await db.sql`select status from wager_transactions where id = ${refund.body.transactionId}`;
        return row?.status === 'REJECTED';
      }, { what: 'the REFUND to exhaust its attempts' });

      const events = (
        await waitFor(async () => {
          const pending = await countRows(db.sql, 'outbox_messages', 'published_at is null');
          return pending === 0 ? queues.receiveAll('events') : undefined;
        }, { what: 'the outbox to drain' })
      ).map((message) => ({ message, envelope: parse(message.Body) }));

      const summary = events.map(({ envelope }) => `${envelope.eventType}:${String(envelope.data['kind'] ?? '')}`);
      expect(summary).toEqual([
        'WagerTransactionProcessed:OPENING',
        'WalletBalanceChanged:',
        'WagerTransactionProcessed:BET',
        'WalletBalanceChanged:',
        'WagerTransactionProcessed:LOSS',
        'WagerTransactionRejected:BET',
        'WagerTransactionPendingReference:REFUND',
        'WagerTransactionRejected:REFUND',
      ]);
      expect(events.at(-1)?.envelope.data['failureCode']).toBe('REFERENCE_NOT_FOUND');
      for (const { message, envelope } of events) {
        expect(envelope).toMatchObject({ aggregateId: wallet.id, version: 1, correlationId: expect.any(String) });
        expect(new Date(envelope.occurredAt).toISOString()).toBe(envelope.occurredAt);
        expect(message.Attributes?.['MessageGroupId']).toBe(wallet.id);
        expect(message.Attributes?.['MessageDeduplicationId']).toBe(envelope.eventId);
      }
      const balanceChanged = events.find(({ envelope }) => envelope.eventType === 'WalletBalanceChanged' && envelope.data['walletVersion'] === 2);
      expect(balanceChanged?.envelope.data).toMatchObject({
        direction: 'DEBIT',
        money: { amount: '10.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '90.00', currency: 'BRL' },
      });
    } finally {
      await app.close();
    }
  });

  it('splits the work between two concurrent publishers without publishing anything twice', async () => {
    // Producer only: events pile up in the outbox.
    const producer = await startApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    const relayHostA = await startApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    const relayHostB = await startApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    try {
      await queues.receiveAll('events', { quietMs: 500 });
      const wallets = await Promise.all(Array.from({ length: 10 }, () => createWallet(producer.url, '1000.00')));
      await Promise.all(
        wallets.flatMap((wallet) => Array.from({ length: 10 }, () => submit(producer.url, wallet, { kind: 'BET', amount: '1.00' }))),
      );
      const pending = await countRows(db.sql, 'outbox_messages', 'published_at is null');
      expect(pending).toBe(10 * 2 + 100 * 2);

      const relay = (host: RunningApp) => {
        const publisher = new RecordingPublisher(host.get<EventPublisher>(EVENT_PUBLISHER));
        const useCase = new RelayOutboxUseCase(host.get<UnitOfWork>(UNIT_OF_WORK), publisher, new SystemClock(), NOOP_METRICS, silent);
        return { publisher, drain: async () => { while ((await useCase.publishBatch(7)).claimed > 0) { /* keep going */ } } };
      };
      const a = relay(relayHostA);
      const b = relay(relayHostB);
      await Promise.all([a.drain(), b.drain()]);

      expect(a.publisher.published.length).toBeGreaterThan(0);
      expect(b.publisher.published.length).toBeGreaterThan(0);
      const overlap = a.publisher.published.filter((id) => b.publisher.published.includes(id));
      expect(overlap).toEqual([]);
      expect(new Set([...a.publisher.published, ...b.publisher.published]).size).toBe(pending);
      expect(await countRows(db.sql, 'outbox_messages', 'published_at is null')).toBe(0);

      const received = await queues.receiveAll('events');
      expect(received.length).toBe(pending);
      expect(new Set(received.map((message) => parse(message.Body).eventId)).size).toBe(pending);
    } finally {
      await Promise.all([producer.close(), relayHostA.close(), relayHostB.close()]);
    }
  });

  it('recovers events committed by an instance that died before publishing them', async () => {
    const victim = await spawnApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    const wallet = await createWallet(victim.url, '50.00');
    await submit(victim.url, wallet, { kind: 'BET', amount: '5.00' });
    await victim.signal('SIGKILL');
    expect(await countRows(db.sql, 'outbox_messages', 'published_at is null')).toBe(4);

    // Another instance (with the relay role) picks the committed events up.
    const survivor = await spawnApp(appEnv(db, queues));
    try {
      await waitFor(async () => (await countRows(db.sql, 'outbox_messages', 'published_at is null')) === 0, {
        what: 'the survivor to publish',
      });
      const events = (await queues.receiveAll('events')).map((message) => parse(message.Body));
      expect(events.filter((event) => event.aggregateId === wallet.id)).toHaveLength(4);
    } finally {
      await survivor.signal('SIGTERM');
    }
  });

  it('releases rows claimed by a relay that crashed mid-batch', async () => {
    const producer = await startApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    const wallet = await createWallet(producer.url, '10.00');
    await producer.close();

    // Claims the rows (FOR UPDATE SKIP LOCKED) and dies while holding the locks.
    const doomed = await spawnApp(appEnv(db, queues, { FAULT_INJECTION: 'outbox:crash-before-publish' }), { waitReady: false });
    expect(await doomed.exited).not.toBe(0);
    expect(await countRows(db.sql, 'outbox_messages', `published_at is null and aggregate_id = '${wallet.id}'`)).toBe(2);

    const survivor = await spawnApp(appEnv(db, queues));
    try {
      await waitFor(async () => (await countRows(db.sql, 'outbox_messages', 'published_at is null')) === 0, {
        what: 'the rows to be released and published',
      });
    } finally {
      await survivor.signal('SIGTERM');
    }
    await queues.receiveAll('events', { quietMs: 500 });
  });

  it('a duplicate publication (crash after publish, before marking) is harmless for an idempotent consumer', async () => {
    const producer = await startApp(appEnv(db, queues, { APP_ROLES: 'api' }));
    const wallet = await createWallet(producer.url, '10.00');
    await submit(producer.url, wallet, { kind: 'WIN', amount: '2.50' });

    // Publishes, then dies before the rows are marked: they stay unpublished.
    const crashing = await spawnApp(appEnv(db, queues, { FAULT_INJECTION: 'outbox:crash-after-publish' }), { waitReady: false });
    expect(await crashing.exited).not.toBe(0);
    expect(await countRows(db.sql, 'outbox_messages', `published_at is null and aggregate_id = '${wallet.id}'`)).toBe(4);

    const survivor = await spawnApp(appEnv(db, queues));
    try {
      await waitFor(async () => (await countRows(db.sql, 'outbox_messages', 'published_at is null')) === 0, {
        what: 'the survivor to republish',
      });
    } finally {
      await survivor.signal('SIGTERM');
    }

    // The FIFO broker deduplicated the republication (same MessageDeduplicationId)...
    const delivered = await queues.receiveAll('events');
    const forWallet = delivered.filter((message) => parse(message.Body).aggregateId === wallet.id);
    expect(forWallet).toHaveLength(4);

    // ...but the guarantee must not depend on it: deliver every event twice more,
    // as a broker without deduplication (or outside its window) would.
    for (const message of forWallet) {
      await queues.client.send(
        new SendMessageCommand({
          QueueUrl: queues.urls.events,
          MessageBody: message.Body,
          MessageGroupId: wallet.id,
          MessageDeduplicationId: `${parse(message.Body).eventId}-again`,
        }),
      );
    }
    const redelivered = await queues.receiveAll('events');
    const projector = new BalanceProjector(producer.get<UnitOfWork>(UNIT_OF_WORK));
    for (const message of [...forWallet, ...redelivered]) {
      await projector.handle(message);
    }
    expect(projector.applied).toBe(4);
    expect(projector.skipped).toBe(4);
    expect(projector.balances.get(wallet.id)).toEqual({ amount: '12.50', version: 2 });
    await producer.close();
  });
});
