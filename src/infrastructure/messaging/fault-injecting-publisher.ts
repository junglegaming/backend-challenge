import type { EventPublisher, PublishReport } from '../../application/ports/system';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { FaultInjector } from '../fault-injection';

/** Test-only decorator: crashes around the publish call to exercise outbox recovery. */
export class FaultInjectingPublisher implements EventPublisher {
  constructor(
    private readonly inner: EventPublisher,
    private readonly faults: FaultInjector,
  ) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishReport> {
    this.faults.crashIf('outbox:crash-before-publish');
    const report = await this.inner.publish(messages);
    if (report.published.length > 0) {
      this.faults.crashIf('outbox:crash-after-publish');
    }
    return report;
  }
}
