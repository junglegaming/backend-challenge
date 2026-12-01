import type { OutboxMessage } from '../../domain/messaging/outbox-message';

export const CLOCK = Symbol('CLOCK');
export const ID_GENERATOR = Symbol('ID_GENERATOR');
export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export const APP_LOGGER = Symbol('APP_LOGGER');
export const METRICS = Symbol('METRICS');

export interface Clock {
  now(): Date;
}

/** Time-ordered unique ids (UUIDv7). */
export interface IdGenerator {
  next(): string;
}

export interface PublishFailure {
  readonly id: string;
  readonly error: string;
}

export interface PublishReport {
  readonly published: readonly string[];
  readonly failed: readonly PublishFailure[];
}

/** Broker-facing side of the outbox relay. */
export interface EventPublisher {
  publish(messages: readonly OutboxMessage[]): Promise<PublishReport>;
}

export type LogFields = Readonly<Record<string, unknown>>;

/** Structured logger; context (correlationId, walletId...) is attached by the adapter. */
export interface AppLogger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}
