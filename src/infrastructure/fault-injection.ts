import { TransientInfrastructureError } from '../application/errors';
import type { AppLogger } from '../application/ports/system';

/**
 * Deterministic failure points for the crash-recovery tests. Activated only
 * through FAULT_INJECTION (comma-separated names), which production never sets.
 *
 *   consumer:crash-after-commit        SIGKILL after the DB commit, before the SQS ack
 *   consumer:transient-failure         every delivery fails with a transient error
 *   consumer:transient-failure-once    only the first delivery fails
 *   outbox:crash-after-publish         SIGKILL after publishing, before marking published
 *   outbox:crash-before-publish        SIGKILL after claiming, before publishing
 */
export type FaultPoint =
  | 'consumer:crash-after-commit'
  | 'consumer:transient-failure'
  | 'consumer:transient-failure-once'
  | 'outbox:crash-after-publish'
  | 'outbox:crash-before-publish';

export class FaultInjector {
  constructor(
    private readonly points: ReadonlySet<string>,
    private readonly logger: AppLogger,
  ) {
    if (points.size > 0) {
      logger.warn('fault injection enabled', { points: [...points] });
    }
  }

  isActive(point: FaultPoint): boolean {
    return this.points.has(point);
  }

  /** Dies the hard way: no shutdown hooks, no flushes beyond the log line. */
  crashIf(point: FaultPoint): void {
    if (this.points.has(point)) {
      this.logger.error('fault injection: killing the process', { point });
      process.kill(process.pid, 'SIGKILL');
    }
  }

  failIf(point: FaultPoint, condition = true): void {
    if (condition && this.points.has(point)) {
      throw new TransientInfrastructureError(`Injected fault at ${point}`, 'fault_injection');
    }
  }
}
