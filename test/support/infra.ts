import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import { SQL } from 'bun';
import { createHash, randomBytes } from 'node:crypto';
import { MIGRATIONS, createOrm } from '../../src/infrastructure/persistence/orm';

/*
 * Real infrastructure for integration tests: PostgreSQL and LocalStack from
 * `docker compose up -d postgres localstack`. Nothing is mocked; every test
 * file gets its own database and its own queues, so files never interfere.
 */

export const ADMIN_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://wagering:wagering@localhost:55432/wagering';
export const AWS_ENDPOINT = process.env['TEST_AWS_ENDPOINT_URL'] ?? 'http://localhost:4566';

const TEMPLATE = `wagering_tpl_${createHash('sha256')
  .update(MIGRATIONS.map((migration) => migration.name).join(','))
  .digest('hex')
  .slice(0, 10)}`;

function databaseUrl(name: string): string {
  const url = new URL(ADMIN_DATABASE_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

export const uniqueSuffix = () => `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

const admin = new SQL({ url: ADMIN_DATABASE_URL, max: 2 });

/** Builds the migrated template database once (guarded by an advisory lock across processes). */
async function ensureTemplate(): Promise<void> {
  const connection = await admin.reserve();
  try {
    await connection`select pg_advisory_lock(hashtext('wagering-test-template'))`;
    const [existing] = await connection`select 1 as found from pg_database where datname = ${TEMPLATE}`;
    if (existing === undefined) {
      await connection.unsafe(`create database "${TEMPLATE}"`);
      const orm = await createOrm(settingsFor(databaseUrl(TEMPLATE), 2));
      try {
        await orm.migrator.up();
      } finally {
        await orm.close(true);
      }
    }
  } finally {
    await connection`select pg_advisory_unlock(hashtext('wagering-test-template'))`;
    connection.release();
  }
}

export function settingsFor(url: string, poolMax = 10) {
  return {
    url,
    poolMax,
    connectTimeoutMs: 5_000,
    lockTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    idleInTransactionTimeoutMs: 60_000,
    debug: false,
    applicationName: 'wagering:test',
  };
}

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  /** Direct SQL access for arrangement and independent assertions. */
  readonly sql: SQL;
  drop(): Promise<void>;
}

export async function createTestDatabase(options: { migrated?: boolean } = {}): Promise<TestDatabase> {
  const name = `wagering_test_${uniqueSuffix()}`;
  if (options.migrated ?? true) {
    await ensureTemplate();
    await admin.unsafe(`create database "${name}" template "${TEMPLATE}"`);
  } else {
    await admin.unsafe(`create database "${name}"`);
  }
  const url = databaseUrl(name);
  const sql = new SQL({ url, max: 4 });
  return {
    name,
    url,
    sql,
    async drop() {
      await sql.close();
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
    },
  };
}

// --- SQS ----------------------------------------------------------------------

export function sqsClient(): SQSClient {
  return new SQSClient({
    region: 'us-east-1',
    endpoint: AWS_ENDPOINT,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    useQueueUrlAsEndpoint: false,
  });
}

export interface TestQueues {
  readonly names: { readonly wager: string; readonly dlq: string; readonly events: string };
  readonly urls: { readonly wager: string; readonly dlq: string; readonly events: string };
  readonly client: SQSClient;
  sendWager(envelope: unknown, options?: { groupId?: string; deduplicationId?: string }): Promise<void>;
  /** Consumes (receives and deletes) everything until the queue stays empty for `quietMs`. */
  receiveAll(queue: 'wager' | 'dlq' | 'events', options?: { quietMs?: number; maxWaitMs?: number }): Promise<Message[]>;
  depth(queue: 'wager' | 'dlq' | 'events'): Promise<{ visible: number; inFlight: number }>;
  destroy(): Promise<void>;
}

export async function createTestQueues(options: { visibilityTimeoutSeconds?: number } = {}): Promise<TestQueues> {
  const client = sqsClient();
  const prefix = `t-${uniqueSuffix()}`;
  const names = { wager: `${prefix}-wager.fifo`, dlq: `${prefix}-dlq.fifo`, events: `${prefix}-events.fifo` };

  const dlqUrl = (
    await client.send(
      new CreateQueueCommand({ QueueName: names.dlq, Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' } }),
    )
  ).QueueUrl as string;
  const dlqArn = (
    await client.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }))
  ).Attributes?.['QueueArn'] as string;
  const wagerUrl = (
    await client.send(
      new CreateQueueCommand({
        QueueName: names.wager,
        Attributes: {
          FifoQueue: 'true',
          ContentBasedDeduplication: 'false',
          VisibilityTimeout: String(options.visibilityTimeoutSeconds ?? 5),
          RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: '10' }),
        },
      }),
    )
  ).QueueUrl as string;
  const eventsUrl = (
    await client.send(
      new CreateQueueCommand({ QueueName: names.events, Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' } }),
    )
  ).QueueUrl as string;
  const urls = { wager: wagerUrl, dlq: dlqUrl, events: eventsUrl };

  return {
    names,
    urls,
    client,
    async sendWager(envelope, sendOptions = {}) {
      const body = envelope as { messageId?: string; data?: { walletId?: string } };
      await client.send(
        new SendMessageCommand({
          QueueUrl: urls.wager,
          MessageBody: typeof envelope === 'string' ? envelope : JSON.stringify(envelope),
          MessageGroupId: sendOptions.groupId ?? body.data?.walletId ?? 'group',
          MessageDeduplicationId: sendOptions.deduplicationId ?? body.messageId ?? uniqueSuffix(),
        }),
      );
    },
    async receiveAll(queue, receiveOptions = {}) {
      const quietMs = receiveOptions.quietMs ?? 1_500;
      const deadline = Date.now() + (receiveOptions.maxWaitMs ?? 20_000);
      const messages: Message[] = [];
      let lastSeen = Date.now();
      while (Date.now() < deadline && Date.now() - lastSeen < quietMs) {
        const output = await client.send(
          new ReceiveMessageCommand({
            QueueUrl: urls[queue],
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 1,
            // Long enough that nothing is received twice while draining.
            VisibilityTimeout: 120,
            MessageAttributeNames: ['All'],
            MessageSystemAttributeNames: ['All'],
          }),
        );
        const received = output.Messages ?? [];
        if (received.length > 0) {
          messages.push(...received);
          lastSeen = Date.now();
          // Deleting is what a consumer does; it also unblocks the FIFO groups.
          await client.send(
            new DeleteMessageBatchCommand({
              QueueUrl: urls[queue],
              Entries: received.map((message, index) => ({ Id: `d${index}`, ReceiptHandle: message.ReceiptHandle })),
            }),
          );
        }
      }
      return messages;
    },
    async depth(queue) {
      const output = await client.send(
        new GetQueueAttributesCommand({
          QueueUrl: urls[queue],
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }),
      );
      return {
        visible: Number(output.Attributes?.['ApproximateNumberOfMessages'] ?? 0),
        inFlight: Number(output.Attributes?.['ApproximateNumberOfMessagesNotVisible'] ?? 0),
      };
    },
    async destroy() {
      for (const url of Object.values(urls)) {
        await client.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => undefined);
      }
      client.destroy();
    },
  };
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) {
        return value;
      }
    } catch (error) {
      last = error;
    }
    await Bun.sleep(options.intervalMs ?? 100);
  }
  throw new Error(`Timed out waiting for ${options.what ?? 'condition'}${last ? `: ${String(last)}` : ''}`);
}
