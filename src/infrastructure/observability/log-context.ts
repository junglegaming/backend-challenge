import { AsyncLocalStorage } from 'node:async_hooks';

/** Identifiers attached to every log line emitted while handling one request or message. */
export interface LogContextFields {
  correlationId?: string;
  requestId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const storage = new AsyncLocalStorage<LogContextFields>();

export const LogContext = {
  /** Runs `fn` with the given fields added to the current context. */
  run<T>(fields: LogContextFields, fn: () => T): T {
    return storage.run({ ...storage.getStore(), ...fields }, fn);
  },

  /** Enriches the current context in place (e.g. once the transaction id is known). */
  assign(fields: LogContextFields): void {
    const store = storage.getStore();
    if (store !== undefined) {
      Object.assign(store, fields);
    }
  },

  current(): Readonly<LogContextFields> {
    return storage.getStore() ?? {};
  },
};
