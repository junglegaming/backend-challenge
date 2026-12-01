import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventPublisher, PublishReport } from '../../application/ports/system';
import type { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { QueueUrlResolver } from './sqs-client';

const SQS_BATCH_LIMIT = 10;

/**
 * Publishes outbox messages to the events FIFO queue.
 *
 *   MessageGroupId          = aggregateId (wallet): per-wallet ordering
 *   MessageDeduplicationId  = eventId: the broker drops re-publications within
 *                             its 5-minute window; consumers dedupe on eventId
 *                             beyond it.
 *
 * Throughput: messages are spread over `lanes` sent in parallel. A wallet
 * always maps to the same lane and each lane is sent in order, so parallelism
 * never reorders the events of one wallet within a batch.
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly queueName: string,
    private readonly lanes = 4,
  ) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishReport> {
    const published: string[] = [];
    const failed: { id: string; error: string }[] = [];
    let queueUrl: string;
    try {
      queueUrl = await this.queues.get(this.queueName);
    } catch (error) {
      return { published, failed: messages.map((message) => ({ id: message.id, error: errorText(error) })) };
    }

    const lanes = Array.from({ length: this.lanes }, () => [] as OutboxMessage[]);
    for (const message of messages) {
      lanes[laneOf(message.aggregateId, this.lanes)]?.push(message);
    }
    await Promise.all(
      lanes.map(async (lane) => {
        for (let start = 0; start < lane.length; start += SQS_BATCH_LIMIT) {
          await this.sendChunk(queueUrl, lane.slice(start, start + SQS_BATCH_LIMIT), published, failed);
        }
      }),
    );
    return { published, failed };
  }

  private async sendChunk(
    queueUrl: string,
    chunk: readonly OutboxMessage[],
    published: string[],
    failed: { id: string; error: string }[],
  ): Promise<void> {
    try {
      const output = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: chunk.map((message, index) => ({
            Id: `m${index}`,
            MessageBody: JSON.stringify(message.payload),
            MessageGroupId: message.aggregateId,
            MessageDeduplicationId: message.id,
            MessageAttributes: {
              eventType: { DataType: 'String', StringValue: message.eventType },
              eventId: { DataType: 'String', StringValue: message.id },
            },
          })),
        }),
      );
      for (const success of output.Successful ?? []) {
        const message = chunk[Number(success.Id?.slice(1))];
        if (message !== undefined) {
          published.push(message.id);
        }
      }
      for (const failure of output.Failed ?? []) {
        const message = chunk[Number(failure.Id?.slice(1))];
        if (message !== undefined) {
          failed.push({ id: message.id, error: `${failure.Code ?? 'Error'}: ${failure.Message ?? ''}` });
        }
      }
    } catch (error) {
      for (const message of chunk) {
        failed.push({ id: message.id, error: errorText(error) });
      }
    }
  }
}

/** Stable lane for an aggregate (FNV-1a over its id). */
function laneOf(aggregateId: string, lanes: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < aggregateId.length; index += 1) {
    hash ^= aggregateId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % lanes;
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
