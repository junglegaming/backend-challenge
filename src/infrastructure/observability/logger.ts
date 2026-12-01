import type { LoggerService } from '@nestjs/common';
import pino, { type Logger } from 'pino';
import type { AppLogger, LogFields } from '../../application/ports/system';
import { LogContext } from './log-context';

/**
 * Paths never written to the logs, whatever the call site passes: monetary
 * values and raw payloads. Logs carry identifiers and outcomes only.
 */
const REDACTED_PATHS = [
  'money',
  'amount',
  'balance',
  'balanceAfter',
  'balanceBefore',
  'initialBalance',
  'payload',
  'body',
  'data',
  'headers.authorization',
  '*.money',
  '*.amount',
  '*.balance',
  '*.payload',
  '*.body',
];

export function createRootLogger(options: { level: string; instanceId: string; destination?: pino.DestinationStream }): Logger {
  return pino(
    {
      level: options.level,
      messageKey: 'message',
      base: { service: 'wagering-processor', instance: options.instanceId },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      mixin: () => ({ ...LogContext.current() }),
      redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
    },
    // Synchronous writes: a line logged right before a crash (or SIGKILL) is never lost.
    options.destination ?? pino.destination({ dest: 1, sync: true }),
  );
}

/** Application-facing logger; context ids come from AsyncLocalStorage. */
export class PinoAppLogger implements AppLogger {
  constructor(private readonly logger: Logger) {}

  debug(message: string, fields: LogFields = {}): void {
    this.logger.debug(fields, message);
  }

  info(message: string, fields: LogFields = {}): void {
    this.logger.info(fields, message);
  }

  warn(message: string, fields: LogFields = {}): void {
    this.logger.warn(fields, message);
  }

  error(message: string, fields: LogFields = {}): void {
    this.logger.error(fields, message);
  }

  child(component: string): PinoAppLogger {
    return new PinoAppLogger(this.logger.child({ component }));
  }

  /** Writes buffered lines out; called last during shutdown so nothing is lost. */
  flush(): Promise<void> {
    return new Promise((resolve) => this.logger.flush(() => resolve()));
  }
}

/** Routes NestJS framework logs through the same JSON logger. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, context?: string): void {
    this.logger.info({ component: context ?? 'nest' }, String(message));
  }

  error(message: unknown, trace?: string, context?: string): void {
    this.logger.error({ component: context ?? 'nest', trace }, String(message));
  }

  warn(message: unknown, context?: string): void {
    this.logger.warn({ component: context ?? 'nest' }, String(message));
  }

  debug(message: unknown, context?: string): void {
    this.logger.debug({ component: context ?? 'nest' }, String(message));
  }

  verbose(message: unknown, context?: string): void {
    this.logger.trace({ component: context ?? 'nest' }, String(message));
  }
}
