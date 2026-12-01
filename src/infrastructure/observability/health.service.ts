import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { QueueUrlResolver } from '../messaging/sqs-client';

export interface DependencyCheck {
  readonly status: 'up' | 'down';
  readonly latencyMs: number;
  readonly error?: string;
}

export interface ReadinessReport {
  readonly status: 'ready' | 'unavailable';
  readonly shuttingDown: boolean;
  readonly checks: { readonly database: DependencyCheck; readonly sqs: DependencyCheck };
}

const CHECK_TIMEOUT_MS = 2_000;

async function timed(check: () => Promise<unknown>): Promise<DependencyCheck> {
  const startedAt = performance.now();
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS)),
    ]);
    return { status: 'up', latencyMs: Math.round(performance.now() - startedAt) };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message.slice(0, 200) : String(error),
    };
  }
}

/**
 * Liveness: the process answers. Readiness: PostgreSQL and SQS answer and the
 * instance is not draining. During shutdown readiness flips to 503 first, so
 * the load balancer stops routing before connections are closed.
 */
export class HealthService {
  private shuttingDown = false;
  private readonly startedAt = Date.now();

  constructor(
    private readonly orm: MikroORM,
    private readonly sqs: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly queueName: string,
    private readonly instanceId: string,
  ) {}

  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  live() {
    return {
      status: 'alive' as const,
      instance: this.instanceId,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1_000),
    };
  }

  async ready(): Promise<ReadinessReport> {
    const [database, sqs] = await Promise.all([
      timed(() => this.orm.em.fork().execute('select 1')),
      timed(async () =>
        this.sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl: await this.queues.get(this.queueName),
            AttributeNames: ['QueueArn'],
          }),
        ),
      ),
    ]);
    const ready = !this.shuttingDown && database.status === 'up' && sqs.status === 'up';
    return { status: ready ? 'ready' : 'unavailable', shuttingDown: this.shuttingDown, checks: { database, sqs } };
  }
}
