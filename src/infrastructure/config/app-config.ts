import { hostname } from 'node:os';
import { z } from 'zod';

export const APP_ROLES = ['api', 'consumer', 'outbox-relay', 'reference-resolver'] as const;
export type AppRole = (typeof APP_ROLES)[number];

const int = (min: number, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);
const flag = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  INSTANCE_ID: z.string().min(1).optional(),
  PORT: int(0, 65_535).default(3000),
  APP_ROLES: z.string().default(APP_ROLES.join(',')),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SHUTDOWN_TIMEOUT_MS: int(1_000).default(25_000),

  DATABASE_URL: z.string().min(1),
  DB_POOL_MAX: int(1, 500).default(20),
  DB_CONNECT_TIMEOUT_MS: int(100).default(5_000),
  DB_LOCK_TIMEOUT_MS: int(100).default(5_000),
  DB_STATEMENT_TIMEOUT_MS: int(100).default(15_000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: int(1_000).default(60_000),
  DB_DEBUG: flag.default(false),

  AWS_REGION: z.string().default('us-east-1'),
  AWS_ENDPOINT_URL: z.string().url().optional(),
  AWS_ACCESS_KEY_ID: z.string().default('test'),
  AWS_SECRET_ACCESS_KEY: z.string().default('test'),
  SQS_WAGER_QUEUE_NAME: z.string().default('wager-transactions.fifo'),
  SQS_WAGER_DLQ_NAME: z.string().default('wager-transactions-dlq.fifo'),
  SQS_EVENTS_QUEUE_NAME: z.string().default('wagering-events.fifo'),
  SQS_CONSUMER_NAME: z.string().default('wager-transactions-consumer'),
  SQS_POLLERS: int(1, 32).default(2),
  SQS_MAX_MESSAGES: int(1, 10).default(10),
  SQS_WAIT_TIME_SECONDS: int(0, 20).default(10),
  SQS_VISIBILITY_TIMEOUT_SECONDS: int(1, 43_200).default(30),
  SQS_MAX_ATTEMPTS: int(1, 100).default(5),
  SQS_RETRY_BASE_SECONDS: int(0, 900).default(1),
  SQS_RETRY_MAX_SECONDS: int(1, 43_200).default(60),

  OUTBOX_POLL_INTERVAL_MS: int(10).default(250),
  OUTBOX_BATCH_SIZE: int(1, 500).default(100),
  OUTBOX_PUBLISH_LANES: int(1, 32).default(4),
  OUTBOX_STATS_INTERVAL_MS: int(100).default(5_000),

  REFERENCE_POLL_INTERVAL_MS: int(10).default(500),
  REFERENCE_BATCH_SIZE: int(1, 500).default(50),
  REFERENCE_RETRY_BASE_MS: int(1).default(500),
  REFERENCE_RETRY_MAX_MS: int(1).default(60_000),
  REFERENCE_MAX_ATTEMPTS: int(1, 1_000).default(12),

  /** Test-only crash/fault points, e.g. "consumer:crash-after-commit". Never set in production. */
  FAULT_INJECTION: z.string().optional(),
});

export interface AppConfig {
  readonly env: 'development' | 'test' | 'production';
  readonly instanceId: string;
  readonly port: number;
  readonly roles: ReadonlySet<AppRole>;
  readonly logLevel: string;
  readonly shutdownTimeoutMs: number;
  readonly database: {
    readonly url: string;
    readonly poolMax: number;
    readonly connectTimeoutMs: number;
    readonly lockTimeoutMs: number;
    readonly statementTimeoutMs: number;
    readonly idleInTransactionTimeoutMs: number;
    readonly debug: boolean;
    readonly applicationName: string;
  };
  readonly aws: {
    readonly region: string;
    readonly endpoint: string | undefined;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
  readonly sqs: {
    readonly wagerQueueName: string;
    readonly wagerDlqName: string;
    readonly eventsQueueName: string;
    readonly consumerName: string;
    readonly pollers: number;
    readonly maxMessages: number;
    readonly waitTimeSeconds: number;
    readonly visibilityTimeoutSeconds: number;
    readonly maxAttempts: number;
    readonly retryBaseSeconds: number;
    readonly retryMaxSeconds: number;
  };
  readonly outbox: {
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly publishLanes: number;
    readonly statsIntervalMs: number;
  };
  readonly references: {
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly retryBaseMs: number;
    readonly retryMaxMs: number;
    readonly maxAttempts: number;
  };
  readonly faultInjection: ReadonlySet<string>;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const env = parsed.data;
  const roles = env.APP_ROLES.split(',')
    .map((role) => role.trim())
    .filter((role) => role.length > 0);
  const unknownRole = roles.find((role) => !(APP_ROLES as readonly string[]).includes(role));
  if (unknownRole !== undefined) {
    throw new Error(`Invalid configuration: unknown role "${unknownRole}" (expected ${APP_ROLES.join(', ')})`);
  }
  const instanceId = env.INSTANCE_ID ?? `${hostname()}-${process.pid}`;
  return {
    env: env.NODE_ENV,
    instanceId,
    port: env.PORT,
    roles: new Set(roles as AppRole[]),
    logLevel: env.LOG_LEVEL,
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    database: {
      url: env.DATABASE_URL,
      poolMax: env.DB_POOL_MAX,
      connectTimeoutMs: env.DB_CONNECT_TIMEOUT_MS,
      lockTimeoutMs: env.DB_LOCK_TIMEOUT_MS,
      statementTimeoutMs: env.DB_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      debug: env.DB_DEBUG,
      applicationName: `wagering:${instanceId}`.slice(0, 63),
    },
    aws: {
      region: env.AWS_REGION,
      endpoint: env.AWS_ENDPOINT_URL,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
    sqs: {
      wagerQueueName: env.SQS_WAGER_QUEUE_NAME,
      wagerDlqName: env.SQS_WAGER_DLQ_NAME,
      eventsQueueName: env.SQS_EVENTS_QUEUE_NAME,
      consumerName: env.SQS_CONSUMER_NAME,
      pollers: env.SQS_POLLERS,
      maxMessages: env.SQS_MAX_MESSAGES,
      waitTimeSeconds: env.SQS_WAIT_TIME_SECONDS,
      visibilityTimeoutSeconds: env.SQS_VISIBILITY_TIMEOUT_SECONDS,
      maxAttempts: env.SQS_MAX_ATTEMPTS,
      retryBaseSeconds: env.SQS_RETRY_BASE_SECONDS,
      retryMaxSeconds: env.SQS_RETRY_MAX_SECONDS,
    },
    outbox: {
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      batchSize: env.OUTBOX_BATCH_SIZE,
      publishLanes: env.OUTBOX_PUBLISH_LANES,
      statsIntervalMs: env.OUTBOX_STATS_INTERVAL_MS,
    },
    references: {
      pollIntervalMs: env.REFERENCE_POLL_INTERVAL_MS,
      batchSize: env.REFERENCE_BATCH_SIZE,
      retryBaseMs: env.REFERENCE_RETRY_BASE_MS,
      retryMaxMs: Math.max(env.REFERENCE_RETRY_MAX_MS, env.REFERENCE_RETRY_BASE_MS),
      maxAttempts: env.REFERENCE_MAX_ATTEMPTS,
    },
    faultInjection: new Set(
      (env.FAULT_INJECTION ?? '')
        .split(',')
        .map((point) => point.trim())
        .filter((point) => point.length > 0),
    ),
  };
}
