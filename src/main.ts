import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from './infrastructure/config/app-config';
import { AppModule } from './infrastructure/nest/app.module';
import { createRootLogger, NestPinoLogger } from './infrastructure/observability/logger';
import { PrometheusMetrics } from './infrastructure/observability/prometheus-metrics';

export interface BootstrapOptions {
  /** Install SIGTERM/SIGINT handlers (off for in-process test apps). */
  readonly handleSignals?: boolean;
}

export async function bootstrap(
  env: NodeJS.ProcessEnv = process.env,
  options: BootstrapOptions = {},
): Promise<NestExpressApplication> {
  const config = loadConfig(env);
  const rootLogger = createRootLogger({ level: config.logLevel, instanceId: config.instanceId });
  const metrics = new PrometheusMetrics({ instanceId: config.instanceId });

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot({ config, rootLogger, metrics }), {
    logger: new NestPinoLogger(rootLogger),
    // Keep-alive connections must not hold the shutdown hostage.
    forceCloseConnections: true,
  });
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '64kb' });

  if (options.handleSignals ?? true) {
    // SIGTERM/SIGINT -> close(): readiness 503, drain workers, close HTTP, close pools.
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        // Safety net: never hang longer than the orchestrator's grace period.
        setTimeout(() => {
          rootLogger.error({ signal }, 'graceful shutdown timed out, exiting');
          process.exit(1);
        }, config.shutdownTimeoutMs + 5_000).unref();
      });
    }
  }

  await app.listen(config.port, '0.0.0.0');
  rootLogger.info({ port: config.port, roles: [...config.roles] }, 'http server listening');
  return app;
}

if (import.meta.main) {
  bootstrap().catch((error: unknown) => {
    console.error(JSON.stringify({ level: 'fatal', message: 'bootstrap failed', error: String(error) }));
    process.exit(1);
  });
}
