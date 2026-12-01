import type { TransactionScope } from './repositories';

export const UNIT_OF_WORK = Symbol('UNIT_OF_WORK');

export interface UnitOfWorkOptions {
  /** Defaults to READ COMMITTED; reconciliation uses REPEATABLE READ for a single snapshot. */
  readonly isolation?: 'READ_COMMITTED' | 'REPEATABLE_READ';
  readonly readOnly?: boolean;
}

/**
 * One database transaction. Everything done through the scope commits or rolls
 * back together; adapters translate driver errors into application errors.
 */
export interface UnitOfWork {
  run<T>(work: (scope: TransactionScope) => Promise<T>, options?: UnitOfWorkOptions): Promise<T>;
}
