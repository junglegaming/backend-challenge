/**
 * Versioned, reversible migrations.
 *
 *   bun run migration:up              apply every pending migration
 *   bun run migration:down            revert the latest migration
 *   bun run migration:down -- --all   revert everything
 *   bun run migration:status          list executed / pending
 */
import { createOrm } from '../src/infrastructure/persistence/orm';

const command = process.argv[2] ?? 'up';
const revertAll = process.argv.includes('--all');
const url = process.env['DATABASE_URL'];
if (url === undefined) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const orm = await createOrm({
  url,
  poolMax: 2,
  connectTimeoutMs: 10_000,
  lockTimeoutMs: 30_000,
  statementTimeoutMs: 120_000,
  idleInTransactionTimeoutMs: 120_000,
  debug: false,
  applicationName: 'wagering:migrations',
});

try {
  const migrator = orm.migrator;
  switch (command) {
    case 'up': {
      const applied = await migrator.up();
      console.log(applied.length === 0 ? 'Schema is up to date.' : `Applied: ${applied.map((m) => m.name).join(', ')}`);
      break;
    }
    case 'down': {
      const reverted = await migrator.down(revertAll ? { to: 0 } : undefined);
      console.log(reverted.length === 0 ? 'Nothing to revert.' : `Reverted: ${reverted.map((m) => m.name).join(', ')}`);
      break;
    }
    case 'status': {
      const executed = await migrator.getExecuted();
      const pending = await migrator.getPending();
      console.log(`Executed (${executed.length}): ${executed.map((m) => m.name).join(', ') || '-'}`);
      console.log(`Pending  (${pending.length}): ${pending.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    default:
      console.error(`Unknown command "${command}" (expected up, down or status)`);
      process.exitCode = 1;
  }
} catch (error) {
  console.error('Migration failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await orm.close(true);
}
