import type { AppLogger } from '../../application/ports/system';
import { describe } from '../../application/wagering/submit-wager-transaction.use-case';

export interface PollingWorkerOptions {
  readonly name: string;
  readonly intervalMs: number;
  /** Returns true when there may be more work right away (full batch). */
  readonly tick: () => Promise<boolean>;
  readonly logger: AppLogger;
}

/**
 * Runs `tick` in a loop: back to back while it reports a full batch, every
 * `intervalMs` otherwise, with capped backoff after errors (database or broker
 * down). `stop()` lets the current tick finish, so a batch is never cut in half
 * by a graceful shutdown.
 */
export class PollingWorker {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly options: PollingWorkerOptions) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loop = this.run();
    this.options.logger.info('worker started', { worker: this.options.name });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    this.options.logger.info('worker stopped', { worker: this.options.name });
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (this.running) {
      let delay = this.options.intervalMs;
      try {
        const busy = await this.options.tick();
        failures = 0;
        if (busy) {
          delay = 0;
        }
      } catch (error) {
        failures += 1;
        delay = Math.min(30_000, this.options.intervalMs * 2 ** Math.min(failures, 8));
        this.options.logger.warn('worker tick failed', {
          worker: this.options.name,
          failures,
          error: describe(error),
        });
      }
      if (delay > 0 && this.running) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    }
  }
}
