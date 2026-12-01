import type { SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import {
  type BeforeApplicationShutdown,
  type DynamicModule,
  Inject,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
  type Type,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { Logger } from 'pino';
import type { Metrics } from '../../application/ports/metrics';
import { APP_LOGGER, CLOCK, EVENT_PUBLISHER, ID_GENERATOR, METRICS, type AppLogger, type Clock, type EventPublisher, type IdGenerator } from '../../application/ports/system';
import { UNIT_OF_WORK, type UnitOfWork } from '../../application/ports/unit-of-work';
import { RelayOutboxUseCase } from '../../application/messaging/relay-outbox.use-case';
import { TransactionQueries, WalletQueries } from '../../application/queries';
import { CreateWalletUseCase } from '../../application/wallet/create-wallet.use-case';
import { ReconcileWalletUseCase } from '../../application/wallet/reconcile-wallet.use-case';
import { ResolvePendingReferencesUseCase } from '../../application/wagering/resolve-pending-references.use-case';
import { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import { RetryPolicy } from '../../domain/shared/retry-policy';
import { WagerSettlementService } from '../../domain/wagering/wager-settlement.service';
import type { AppConfig } from '../config/app-config';
import { FaultInjector } from '../fault-injection';
import { AllowAllAuthenticator, PROVIDER_AUTHENTICATOR, ProviderAuthGuard } from '../http/auth';
import { OperationsController, WageringController, WalletsController } from '../http/controllers';
import { HttpExceptionFilter } from '../http/http-exception.filter';
import { requestContextMiddleware } from '../http/request-context.middleware';
import { FaultInjectingPublisher } from '../messaging/fault-injecting-publisher';
import { QueueUrlResolver, createSqsClient } from '../messaging/sqs-client';
import { SqsEventPublisher } from '../messaging/sqs-event-publisher';
import { SqsWagerConsumer } from '../messaging/sqs-wager-consumer';
import { HealthService } from '../observability/health.service';
import { PinoAppLogger } from '../observability/logger';
import type { PrometheusMetrics } from '../observability/prometheus-metrics';
import { MikroOrmUnitOfWork } from '../persistence/mikro-orm-unit-of-work';
import { createOrm } from '../persistence/orm';
import { SystemClock, UuidV7Generator } from '../system';
import { PollingWorker } from '../workers/polling-worker';
import { APP_CONFIG, FAULTS, ORM, PROMETHEUS, QUEUE_URLS, SQS } from './tokens';

export interface AppModuleOptions {
  readonly config: AppConfig;
  readonly rootLogger: Logger;
  readonly metrics: PrometheusMetrics;
}

const OUTBOX_RELAY = Symbol('OUTBOX_RELAY');
const REFERENCE_RESOLVER = Symbol('REFERENCE_RESOLVER');

/**
 * Starts the background workers of the roles this instance runs and drains
 * them on shutdown (SIGTERM): readiness flips to 503, the consumer stops
 * polling and finishes in-flight messages, the relays finish their batch.
 * Connections are closed last, after the HTTP server.
 */
@Injectable()
class Lifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(APP_LOGGER) private readonly logger: PinoAppLogger,
    @Inject(ORM) private readonly orm: MikroORM,
    @Inject(SQS) private readonly sqs: SQSClient,
    private readonly health: HealthService,
    private readonly consumer: SqsWagerConsumer,
    @Inject(OUTBOX_RELAY) private readonly outboxRelay: PollingWorker,
    @Inject(REFERENCE_RESOLVER) private readonly referenceResolver: PollingWorker,
  ) {}

  onApplicationBootstrap(): void {
    const { roles } = this.config;
    if (roles.has('consumer')) this.consumer.start();
    if (roles.has('outbox-relay')) this.outboxRelay.start();
    if (roles.has('reference-resolver')) this.referenceResolver.start();
    this.logger.info('instance started', { roles: [...roles] });
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info('graceful shutdown started', { signal });
    this.health.markShuttingDown();
    await Promise.all([
      this.consumer.stop(this.config.shutdownTimeoutMs),
      this.outboxRelay.stop(),
      this.referenceResolver.stop(),
    ]);
  }

  async onApplicationShutdown(): Promise<void> {
    this.sqs.destroy();
    await this.orm.close();
    this.logger.info('graceful shutdown completed');
    await this.logger.flush();
  }
}

function infrastructureProviders(options: AppModuleOptions): Provider[] {
  const { config } = options;
  return [
    { provide: APP_CONFIG, useValue: config },
    { provide: PROMETHEUS, useValue: options.metrics },
    { provide: METRICS, useValue: options.metrics },
    { provide: APP_LOGGER, useValue: new PinoAppLogger(options.rootLogger) },
    { provide: CLOCK, useClass: SystemClock },
    { provide: ID_GENERATOR, useClass: UuidV7Generator },
    {
      provide: FAULTS,
      useFactory: (logger: AppLogger) => new FaultInjector(config.faultInjection, logger),
      inject: [APP_LOGGER],
    },
    {
      provide: ORM,
      useFactory: (logger: AppLogger) => createOrm(config.database, (message) => logger.debug(message)),
      inject: [APP_LOGGER],
    },
    {
      provide: UNIT_OF_WORK,
      useFactory: (orm: MikroORM, metrics: Metrics) => new MikroOrmUnitOfWork(orm, metrics),
      inject: [ORM, METRICS],
    },
    { provide: SQS, useFactory: () => createSqsClient(config.aws) },
    { provide: QUEUE_URLS, useFactory: (client: SQSClient) => new QueueUrlResolver(client), inject: [SQS] },
    {
      provide: EVENT_PUBLISHER,
      useFactory: (client: SQSClient, queues: QueueUrlResolver, faults: FaultInjector): EventPublisher => {
        const publisher = new SqsEventPublisher(client, queues, config.sqs.eventsQueueName, config.outbox.publishLanes);
        return config.faultInjection.size > 0 ? new FaultInjectingPublisher(publisher, faults) : publisher;
      },
      inject: [SQS, QUEUE_URLS, FAULTS],
    },
    {
      provide: HealthService,
      useFactory: (orm: MikroORM, client: SQSClient, queues: QueueUrlResolver) =>
        new HealthService(orm, client, queues, config.sqs.wagerQueueName, config.instanceId),
      inject: [ORM, SQS, QUEUE_URLS],
    },
  ];
}

function applicationProviders(config: AppConfig): Provider[] {
  const core = [UNIT_OF_WORK, WagerSettlementService, CLOCK, ID_GENERATOR, METRICS, APP_LOGGER];
  return [
    {
      provide: WagerSettlementService,
      useFactory: () =>
        new WagerSettlementService(
          RetryPolicy.exponential({
            baseDelayMs: config.references.retryBaseMs,
            maxDelayMs: config.references.retryMaxMs,
            maxAttempts: config.references.maxAttempts,
          }),
        ),
    },
    {
      provide: SubmitWagerTransactionUseCase,
      useFactory: (
        uow: UnitOfWork,
        settlement: WagerSettlementService,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: AppLogger,
      ) => new SubmitWagerTransactionUseCase(uow, settlement, clock, ids, metrics, logger),
      inject: core,
    },
    {
      provide: ResolvePendingReferencesUseCase,
      useFactory: (
        uow: UnitOfWork,
        settlement: WagerSettlementService,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: AppLogger,
      ) => new ResolvePendingReferencesUseCase(uow, settlement, clock, ids, metrics, logger),
      inject: core,
    },
    {
      provide: CreateWalletUseCase,
      useFactory: (uow: UnitOfWork, clock: Clock, ids: IdGenerator, logger: AppLogger) =>
        new CreateWalletUseCase(uow, clock, ids, logger),
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR, APP_LOGGER],
    },
    {
      provide: ReconcileWalletUseCase,
      useFactory: (uow: UnitOfWork, clock: Clock, metrics: Metrics, logger: AppLogger) =>
        new ReconcileWalletUseCase(uow, clock, metrics, logger),
      inject: [UNIT_OF_WORK, CLOCK, METRICS, APP_LOGGER],
    },
    {
      provide: RelayOutboxUseCase,
      useFactory: (uow: UnitOfWork, publisher: EventPublisher, clock: Clock, metrics: Metrics, logger: AppLogger) =>
        new RelayOutboxUseCase(uow, publisher, clock, metrics, logger),
      inject: [UNIT_OF_WORK, EVENT_PUBLISHER, CLOCK, METRICS, APP_LOGGER],
    },
    { provide: WalletQueries, useFactory: (uow: UnitOfWork) => new WalletQueries(uow), inject: [UNIT_OF_WORK] },
    { provide: TransactionQueries, useFactory: (uow: UnitOfWork) => new TransactionQueries(uow), inject: [UNIT_OF_WORK] },
  ];
}

function workerProviders(config: AppConfig): Provider[] {
  return [
    {
      provide: SqsWagerConsumer,
      useFactory: (
        client: SQSClient,
        queues: QueueUrlResolver,
        useCase: SubmitWagerTransactionUseCase,
        clock: Clock,
        metrics: PrometheusMetrics,
        logger: PinoAppLogger,
        faults: FaultInjector,
      ) =>
        new SqsWagerConsumer(client, queues, useCase, config.sqs, clock, metrics, logger.child('sqs-consumer'), faults),
      inject: [SQS, QUEUE_URLS, SubmitWagerTransactionUseCase, CLOCK, PROMETHEUS, APP_LOGGER, FAULTS],
    },
    {
      provide: OUTBOX_RELAY,
      useFactory: (relay: RelayOutboxUseCase, logger: PinoAppLogger) => {
        let lastSample = 0;
        return new PollingWorker({
          name: 'outbox-relay',
          intervalMs: config.outbox.pollIntervalMs,
          logger: logger.child('outbox-relay'),
          tick: async () => {
            if (Date.now() - lastSample >= config.outbox.statsIntervalMs) {
              lastSample = Date.now();
              await relay.sampleState();
            }
            const report = await relay.publishBatch(config.outbox.batchSize);
            return report.claimed === config.outbox.batchSize;
          },
        });
      },
      inject: [RelayOutboxUseCase, APP_LOGGER],
    },
    {
      provide: REFERENCE_RESOLVER,
      useFactory: (resolver: ResolvePendingReferencesUseCase, logger: PinoAppLogger) =>
        new PollingWorker({
          name: 'reference-resolver',
          intervalMs: config.references.pollIntervalMs,
          logger: logger.child('reference-resolver'),
          tick: async () => (await resolver.runOnce(config.references.batchSize)).examined === config.references.batchSize,
        }),
      inject: [ResolvePendingReferencesUseCase, APP_LOGGER],
    },
    Lifecycle,
  ];
}

@Module({})
export class AppModule implements NestModule {
  constructor(
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(APP_LOGGER) private readonly logger: PinoAppLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  static forRoot(options: AppModuleOptions): DynamicModule {
    const { config } = options;
    const controllers: Type[] = [OperationsController];
    if (config.roles.has('api')) {
      controllers.push(WalletsController, WageringController);
    }
    return {
      module: AppModule,
      controllers,
      providers: [
        ...infrastructureProviders(options),
        ...applicationProviders(config),
        ...workerProviders(config),
        { provide: PROVIDER_AUTHENTICATOR, useClass: AllowAllAuthenticator },
        { provide: APP_GUARD, useClass: ProviderAuthGuard },
        {
          provide: APP_FILTER,
          useFactory: (logger: PinoAppLogger) => new HttpExceptionFilter(logger.child('http')),
          inject: [APP_LOGGER],
        },
      ],
      exports: [UNIT_OF_WORK, ORM, SubmitWagerTransactionUseCase, CreateWalletUseCase, ReconcileWalletUseCase],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(requestContextMiddleware(this.ids, this.logger.child('http'), this.config.instanceId)).forRoutes('*');
  }
}
