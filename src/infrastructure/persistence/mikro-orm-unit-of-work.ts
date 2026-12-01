import { IsolationLevel } from '@mikro-orm/core';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { Metrics } from '../../application/ports/metrics';
import type { TransactionScope } from '../../application/ports/repositories';
import type { UnitOfWork, UnitOfWorkOptions } from '../../application/ports/unit-of-work';
import { translateDatabaseError } from './database-errors';
import { createTransactionScope } from './repositories';

/**
 * Unit of work on top of `EntityManager.transactional()`.
 *
 * Each run forks the EntityManager, so it gets its own identity map and its
 * own connection for the whole transaction; nothing leaks between requests.
 * Statement and lock timeouts are configured on the connection itself (see
 * orm.ts), so no extra round trip is spent per transaction.
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  constructor(
    private readonly orm: MikroORM,
    private readonly metrics: Metrics,
  ) {}

  async run<T>(work: (scope: TransactionScope) => Promise<T>, options: UnitOfWorkOptions = {}): Promise<T> {
    const em = this.orm.em.fork();
    try {
      return await em.transactional((tx) => work(createTransactionScope(tx, this.metrics)), {
        isolationLevel:
          options.isolation === 'REPEATABLE_READ' ? IsolationLevel.REPEATABLE_READ : IsolationLevel.READ_COMMITTED,
        ...(options.readOnly === true ? { readOnly: true } : {}),
      });
    } catch (error) {
      throw translateDatabaseError(error, this.metrics);
    }
  }
}
