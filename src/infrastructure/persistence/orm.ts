import { Migrator } from '@mikro-orm/migrations';
import { defineConfig, MikroORM, type Options } from '@mikro-orm/postgresql';
import type { AppConfig } from '../config/app-config';
import { ENTITY_SCHEMAS } from './entities';
import { Migration20260801000000_InitialSchema } from './migrations/Migration20260801000000_InitialSchema';
import { Migration20260801000100_IntegrityTriggers } from './migrations/Migration20260801000100_IntegrityTriggers';

/** Explicit, ordered list: no file-system discovery, identical in every runtime. */
export const MIGRATIONS = [
  { name: 'Migration20260801000000_InitialSchema', class: Migration20260801000000_InitialSchema },
  { name: 'Migration20260801000100_IntegrityTriggers', class: Migration20260801000100_IntegrityTriggers },
];

export type DatabaseSettings = AppConfig['database'];

export function ormOptions(settings: DatabaseSettings, logger?: (message: string) => void): Options {
  return defineConfig({
    clientUrl: settings.url,
    entities: ENTITY_SCHEMAS,
    pool: { min: 0, max: settings.poolMax, idleTimeoutMillis: 30_000 },
    // Passed to pg.Pool: every connection starts with these session settings,
    // so no round trip is spent on SET LOCAL per transaction.
    driverOptions: {
      connectionTimeoutMillis: settings.connectTimeoutMs,
      lock_timeout: settings.lockTimeoutMs,
      statement_timeout: settings.statementTimeoutMs,
      idle_in_transaction_session_timeout: settings.idleInTransactionTimeoutMs,
      application_name: settings.applicationName,
    },
    extensions: [Migrator],
    migrations: {
      migrationsList: MIGRATIONS,
      snapshot: false,
      snapshotOnMigrate: false,
      transactional: true,
      allOrNothing: true,
      silent: true,
    },
    forceUtcTimezone: true,
    allowGlobalContext: false,
    ensureDatabase: false,
    debug: settings.debug,
    ...(logger === undefined ? {} : { logger }),
  });
}

export function createOrm(settings: DatabaseSettings, logger?: (message: string) => void): Promise<MikroORM> {
  return MikroORM.init(ormOptions(settings, logger));
}
