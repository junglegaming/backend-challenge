import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Subprocess } from 'bun';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { bootstrap } from '../../src/main';
import { AWS_ENDPOINT, uniqueSuffix, waitFor, type TestDatabase, type TestQueues } from './infra';

const ROOT = resolve(import.meta.dir, '../..');

/** Fast timings so retries, backoff and references resolve within a test. */
export function appEnv(
  db: TestDatabase,
  queues: TestQueues,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    NODE_ENV: 'test',
    PORT: '0',
    LOG_LEVEL: process.env['TEST_LOG_LEVEL'] ?? 'silent',
    INSTANCE_ID: `test-${uniqueSuffix()}`,
    DATABASE_URL: db.url,
    DB_POOL_MAX: '12',
    DB_LOCK_TIMEOUT_MS: '5000',
    AWS_REGION: 'us-east-1',
    AWS_ENDPOINT_URL: AWS_ENDPOINT,
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    SQS_WAGER_QUEUE_NAME: queues.names.wager,
    SQS_WAGER_DLQ_NAME: queues.names.dlq,
    SQS_EVENTS_QUEUE_NAME: queues.names.events,
    SQS_POLLERS: '2',
    SQS_WAIT_TIME_SECONDS: '1',
    SQS_VISIBILITY_TIMEOUT_SECONDS: '5',
    SQS_MAX_ATTEMPTS: '3',
    SQS_RETRY_BASE_SECONDS: '1',
    SQS_RETRY_MAX_SECONDS: '2',
    OUTBOX_POLL_INTERVAL_MS: '50',
    OUTBOX_STATS_INTERVAL_MS: '500',
    REFERENCE_POLL_INTERVAL_MS: '50',
    REFERENCE_RETRY_BASE_MS: '100',
    REFERENCE_RETRY_MAX_MS: '400',
    REFERENCE_MAX_ATTEMPTS: '4',
    SHUTDOWN_TIMEOUT_MS: '10000',
    ...overrides,
  };
}

export interface RunningApp {
  readonly url: string;
  readonly app: NestExpressApplication;
  get<T>(token: unknown): T;
  close(): Promise<void>;
}

/** The real application (Nest + Postgres + SQS) inside the test process. */
export async function startApp(env: Record<string, string>): Promise<RunningApp> {
  const app = await bootstrap(env, { handleSignals: false });
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    app,
    get: <T>(token: unknown) => app.get(token as never) as T,
    close: () => app.close(),
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolvePort(port));
    });
  });
}

export interface SpawnedApp {
  readonly url: string;
  readonly pid: number;
  readonly process: Subprocess;
  readonly logs: string[];
  /** Resolves with the exit code once the process is gone. */
  readonly exited: Promise<number>;
  signal(signal: 'SIGTERM' | 'SIGKILL'): Promise<number>;
}

/** A separate OS process running `bun src/main.ts`: real multi-instance behaviour. */
export async function spawnApp(
  env: Record<string, string>,
  options: { waitReady?: boolean } = {},
): Promise<SpawnedApp> {
  const port = await freePort();
  const child = Bun.spawn(['bun', 'src/main.ts'], {
    cwd: ROOT,
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env, PORT: String(port), LOG_LEVEL: env['LOG_LEVEL'] === 'silent' ? 'info' : (env['LOG_LEVEL'] ?? 'info') },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const logs: string[] = [];
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      logs.push(...decoder.decode(chunk).split('\n').filter((line) => line.length > 0));
    }
  };
  void collect(child.stdout as ReadableStream<Uint8Array>);
  void collect(child.stderr as ReadableStream<Uint8Array>);

  const url = `http://127.0.0.1:${port}`;
  if (options.waitReady ?? true) {
    await waitFor(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`app exited early (${child.exitCode}): ${logs.slice(-5).join('\n')}`);
        }
        const response = await fetch(`${url}/health/ready`).catch(() => undefined);
        return response?.ok === true;
      },
      { timeoutMs: 20_000, what: `app on port ${port} to become ready` },
    );
  }
  return {
    url,
    pid: child.pid,
    process: child,
    logs,
    exited: child.exited,
    async signal(signal) {
      child.kill(signal);
      return child.exited;
    },
  };
}
