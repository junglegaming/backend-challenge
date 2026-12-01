import type { Message } from '@aws-sdk/client-sqs';
import type { UnitOfWork } from '../../src/application/ports/unit-of-work';
import { sha256Hex } from '../../src/application/idempotency/payload-hash';
import { InboxMessage } from '../../src/domain/messaging/inbox-message';

/**
 * Example downstream consumer of the integration events: keeps the last known
 * balance per wallet. It deduplicates on eventId with the same persistent
 * inbox the service itself uses, so a re-published event is applied once even
 * when the broker cannot catch the duplicate (e.g. beyond the FIFO 5-minute
 * deduplication window).
 */
export class BalanceProjector {
  readonly balances = new Map<string, { amount: string; version: number }>();
  applied = 0;
  skipped = 0;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly consumerName = 'example-balance-projection',
  ) {}

  async handle(message: Message): Promise<void> {
    const envelope = JSON.parse(message.Body ?? '{}') as {
      eventId: string;
      eventType: string;
      data: { walletId: string; balanceAfter: { amount: string }; walletVersion: number };
    };
    const fresh = await this.uow.run(async (scope) => {
      const inbox = InboxMessage.receive({
        consumerName: this.consumerName,
        messageId: envelope.eventId,
        payloadHash: sha256Hex(message.Body ?? ''),
        receivedAt: new Date(),
      });
      inbox.markProcessed(new Date());
      return (await scope.inbox.register(inbox)).status === 'NEW';
    });
    if (!fresh) {
      this.skipped += 1;
      return;
    }
    if (envelope.eventType === 'WalletBalanceChanged') {
      const current = this.balances.get(envelope.data.walletId);
      // Versions make the projection order-independent as well.
      if (current === undefined || current.version < envelope.data.walletVersion) {
        this.balances.set(envelope.data.walletId, {
          amount: envelope.data.balanceAfter.amount,
          version: envelope.data.walletVersion,
        });
      }
    }
    this.applied += 1;
  }
}
