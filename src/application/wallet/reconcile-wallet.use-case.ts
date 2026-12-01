import type { Money } from '../../domain/money/money';
import { WalletNotFoundError } from '../errors';
import type { Metrics } from '../ports/metrics';
import type { AppLogger, Clock } from '../ports/system';
import type { UnitOfWork } from '../ports/unit-of-work';

export interface ReconciliationReport {
  readonly walletId: string;
  readonly storedBalance: Money;
  readonly calculatedBalance: Money;
  /** stored - calculated. */
  readonly difference: Money;
  readonly consistent: boolean;
  readonly checkedEntries: number;
  readonly walletVersion: number;
  readonly lastEntryVersion: number | null;
  readonly chainBreaks: number;
  readonly checkedAt: Date;
}

/**
 * Rebuilds the balance from the ledger and compares it with the materialized
 * balance. Runs in one REPEATABLE READ snapshot, so concurrent writes can never
 * show up as a false divergence, and it takes no locks.
 *
 * Divergences are never corrected here: they are logged, counted in a metric
 * and reported, because silently "fixing" a balance would hide the bug that
 * caused it.
 */
export class ReconcileWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly logger: AppLogger,
  ) {}

  async execute(walletId: string): Promise<ReconciliationReport> {
    const report = await this.uow.run(
      async (scope) => {
        const wallet = await scope.wallets.findById(walletId);
        if (wallet === undefined) {
          throw new WalletNotFoundError(walletId);
        }
        const summary = await scope.ledger.summarize(walletId, wallet.currency);
        const calculatedBalance = summary.totalCredits.subtract(summary.totalDebits);
        const difference = wallet.balance.subtract(calculatedBalance);
        const last = summary.lastEntry;
        const tailMatches =
          last === undefined
            ? wallet.balance.isZero() && wallet.version === 1
            : last.balanceAfter.equals(wallet.balance) && last.walletVersion === wallet.version;
        return {
          walletId,
          storedBalance: wallet.balance,
          calculatedBalance,
          difference,
          consistent: difference.isZero() && summary.chainBreaks === 0 && tailMatches,
          checkedEntries: summary.entryCount,
          walletVersion: wallet.version,
          lastEntryVersion: last?.walletVersion ?? null,
          chainBreaks: summary.chainBreaks,
          checkedAt: this.clock.now(),
        };
      },
      { isolation: 'REPEATABLE_READ', readOnly: true },
    );

    this.metrics.reconciliation(report.consistent);
    if (report.consistent) {
      this.logger.info('wallet reconciled', { walletId, checkedEntries: report.checkedEntries });
    } else {
      this.logger.error('wallet reconciliation divergence', {
        walletId,
        checkedEntries: report.checkedEntries,
        chainBreaks: report.chainBreaks,
        walletVersion: report.walletVersion,
        lastEntryVersion: report.lastEntryVersion,
        balanceMatches: report.difference.isZero(),
      });
    }
    return report;
  }
}
