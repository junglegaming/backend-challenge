import {
  ChangeMessageVisibilityBatchCommand,
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { ApplicationError } from '../../application/errors';
import type { Metrics } from '../../application/ports/metrics';
import type { AppLogger, Clock } from '../../application/ports/system';
import { describe } from '../../application/wagering/submit-wager-transaction.use-case';
import type { SubmitWagerTransactionUseCase } from '../../application/wagering/submit-wager-transaction.use-case';
import { DomainValidationError } from '../../domain/shared/domain-error';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction';
import type { AppConfig } from '../config/app-config';
import { WagerRequestedEnvelopeSchema, toSubmitCommand, type WagerRequestedEnvelope } from '../contracts/wager-contracts';
import type { FaultInjector } from '../fault-injection';
import { LogContext } from '../observability/log-context';
import type { QueueUrlResolver } from './sqs-client';

type Outcome = 'ACKED' | 'RETRY' | 'DEAD_LETTERED';

type Disposition =
  | { readonly type: 'ACK'; readonly outcome: 'acked' | 'duplicate' }
  | { readonly type: 'RETRY'; readonly reason: string }
  | { readonly type: 'DEAD_LETTER'; readonly reason: string; readonly detail: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Consumes `wager-transactions.fifo` through the same use case as the HTTP API.
 *
 * - Deduplication: persistent inbox keyed by (consumerName, messageId), written
 *   in the same SQL transaction as the effects.
 * - Ack (DeleteMessage) only after the commit. A crash in between means a
 *   redelivery, which the inbox turns into a no-op.
 * - Errors: business outcomes (PROCESSED/REJECTED/PENDING_REFERENCE) are acked;
 *   transient errors are retried with exponential backoff via the visibility
 *   timeout, up to SQS_MAX_ATTEMPTS; malformed, conflicting or permanently
 *   failing messages go to the DLQ with the reason attached.
 * - FIFO: messages of one MessageGroupId are processed in order; different
 *   groups (wallets) run in parallel. A retried message holds back the rest
 *   of its group.
 * - SIGTERM: stop polling, finish the messages already being processed, give
 *   the untouched ones back to the queue (visibility 0).
 */
export class SqsWagerConsumer {
  private running = false;
  private abort = new AbortController();
  private loops: Promise<void>[] = [];
  private dlqSampler: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrlResolver,
    private readonly useCase: SubmitWagerTransactionUseCase,
    private readonly settings: AppConfig['sqs'],
    private readonly clock: Clock,
    private readonly metrics: Metrics & { dlqDepth?: { set(value: number): void } },
    private readonly logger: AppLogger,
    private readonly faults: FaultInjector,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.abort = new AbortController();
    this.loops = Array.from({ length: this.settings.pollers }, (_, index) => this.pollLoop(index));
    this.dlqSampler = setInterval(() => void this.sampleDlqDepth(), 15_000);
    this.logger.info('sqs consumer started', { queue: this.settings.wagerQueueName, pollers: this.settings.pollers });
  }

  async stop(timeoutMs: number): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.abort.abort();
    if (this.dlqSampler !== undefined) {
      clearInterval(this.dlqSampler);
    }
    const drained = await Promise.race([
      Promise.allSettled(this.loops).then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    this.logger.info('sqs consumer stopped', { drained });
  }

  private async pollLoop(index: number): Promise<void> {
    let failures = 0;
    while (this.running) {
      let messages: Message[];
      try {
        const queueUrl = await this.queues.get(this.settings.wagerQueueName);
        const output = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: this.settings.maxMessages,
            WaitTimeSeconds: this.settings.waitTimeSeconds,
            VisibilityTimeout: this.settings.visibilityTimeoutSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId', 'SentTimestamp'],
            MessageAttributeNames: ['All'],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = output.Messages ?? [];
        failures = 0;
      } catch (error) {
        if (!this.running) {
          break;
        }
        failures += 1;
        this.logger.warn('sqs receive failed', { poller: index, error: describe(error) });
        await sleep(Math.min(30_000, 500 * 2 ** Math.min(failures, 6)));
        continue;
      }
      if (messages.length > 0) {
        await this.processBatch(messages);
      }
    }
  }

  private async processBatch(messages: readonly Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.['MessageGroupId'] ?? message.MessageId ?? 'unknown';
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }
    await Promise.all([...groups.values()].map((group) => this.processGroup(group)));
  }

  private async processGroup(group: readonly Message[]): Promise<void> {
    for (let index = 0; index < group.length; index += 1) {
      if (!this.running) {
        await this.release(group.slice(index), 'shutdown');
        return;
      }
      const outcome = await this.handle(group[index] as Message);
      if (outcome === 'RETRY') {
        // Keep FIFO order: later messages of the group must not overtake it.
        await this.release(group.slice(index + 1), 'group_blocked');
        return;
      }
    }
  }

  private async handle(message: Message): Promise<Outcome> {
    const receiveCount = Number(message.Attributes?.['ApproximateReceiveCount'] ?? '1');
    const envelope = this.parse(message);
    if (envelope instanceof Error) {
      return this.deadLetter(message, 'INVALID_MESSAGE', envelope.message, receiveCount);
    }
    const { data } = envelope;
    return LogContext.run(
      {
        correlationId: envelope.correlationId ?? envelope.messageId,
        messageId: envelope.messageId,
        providerId: data.providerId,
        walletId: data.walletId,
      },
      async () => {
        const disposition = await this.process(envelope, receiveCount);
        switch (disposition.type) {
          case 'ACK':
            await this.ack(message);
            this.metrics.sqsMessage(this.settings.wagerQueueName, disposition.outcome);
            return 'ACKED';
          case 'DEAD_LETTER':
            return this.deadLetter(message, disposition.reason, disposition.detail, receiveCount);
          case 'RETRY':
            if (receiveCount >= this.settings.maxAttempts) {
              return this.deadLetter(message, 'RETRIES_EXHAUSTED', disposition.reason, receiveCount);
            }
            await this.retryLater(message, receiveCount, disposition.reason);
            return 'RETRY';
        }
      },
    );
  }

  private async process(envelope: WagerRequestedEnvelope, receiveCount: number): Promise<Disposition> {
    try {
      this.faults.failIf('consumer:transient-failure');
      this.faults.failIf('consumer:transient-failure-once', receiveCount === 1);
      const result = await this.useCase.execute(toSubmitCommand(envelope.data, envelope.data.idempotencyKey), {
        source: 'sqs',
        correlationId: envelope.correlationId ?? envelope.messageId,
        causationId: envelope.messageId,
        inbox: {
          consumerName: this.settings.consumerName,
          messageId: envelope.messageId,
          receivedAt: this.clock.now(),
        },
      });
      // Committed. A crash from here on leaves the message un-acked: redelivery + inbox dedup.
      this.faults.crashIf('consumer:crash-after-commit');
      if (result.type === 'DUPLICATE_MESSAGE') {
        return { type: 'ACK', outcome: 'duplicate' };
      }
      LogContext.assign({ transactionId: result.transaction.id });
      if (result.transaction.status === WagerTransactionStatus.Failed) {
        return { type: 'DEAD_LETTER', reason: 'PROCESSING_FAILED', detail: `transaction ${result.transaction.id} FAILED` };
      }
      return { type: 'ACK', outcome: 'acked' };
    } catch (error) {
      if (error instanceof DomainValidationError) {
        return { type: 'DEAD_LETTER', reason: error.code, detail: error.message };
      }
      if (error instanceof ApplicationError) {
        if (error.kind === 'TRANSIENT') {
          return { type: 'RETRY', reason: describe(error) };
        }
        return { type: 'DEAD_LETTER', reason: error.code, detail: error.message };
      }
      return { type: 'DEAD_LETTER', reason: 'PROCESSING_FAILED', detail: describe(error) };
    }
  }

  private parse(message: Message): WagerRequestedEnvelope | Error {
    let body: unknown;
    try {
      body = JSON.parse(message.Body ?? '');
    } catch {
      return new Error('Body is not valid JSON');
    }
    const result = WagerRequestedEnvelopeSchema.safeParse(body);
    if (!result.success) {
      const issues = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      return new Error(`Invalid envelope: ${issues.join('; ')}`.slice(0, 500));
    }
    return result.data;
  }

  private async ack(message: Message): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: await this.queues.get(this.settings.wagerQueueName),
        ReceiptHandle: message.ReceiptHandle,
      }),
    );
  }

  /** Exponential backoff through the visibility timeout (the message stays in the queue). */
  private async retryLater(message: Message, receiveCount: number, reason: string): Promise<void> {
    const base = this.settings.retryBaseSeconds * 2 ** Math.max(0, receiveCount - 1);
    const delay = Math.min(this.settings.retryMaxSeconds, Math.round(base * (0.8 + Math.random() * 0.4)));
    this.metrics.sqsMessage(this.settings.wagerQueueName, 'retried');
    this.metrics.retry('sqs-consume', 'transient');
    this.logger.warn('message will be retried', { receiveCount, delaySeconds: delay, reason });
    try {
      await this.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: await this.queues.get(this.settings.wagerQueueName),
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: delay,
        }),
      );
    } catch (error) {
      // The current visibility timeout expires anyway: still a retry, just later.
      this.logger.warn('could not change message visibility', { error: describe(error) });
    }
  }

  /** Returns messages to the queue right away (shutdown, or held back behind a retry). */
  private async release(messages: readonly Message[], reason: string): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    try {
      await this.client.send(
        new ChangeMessageVisibilityBatchCommand({
          QueueUrl: await this.queues.get(this.settings.wagerQueueName),
          Entries: messages.map((message, index) => ({
            Id: `r${index}`,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: 0,
          })),
        }),
      );
      for (let index = 0; index < messages.length; index += 1) {
        this.metrics.sqsMessage(this.settings.wagerQueueName, 'released');
      }
      this.logger.info('messages released back to the queue', { count: messages.length, reason });
    } catch (error) {
      this.logger.warn('could not release messages; they reappear after the visibility timeout', {
        error: describe(error),
      });
    }
  }

  private async deadLetter(message: Message, reason: string, detail: string, receiveCount: number): Promise<Outcome> {
    try {
      await this.client.send(
        new SendMessageCommand({
          QueueUrl: await this.queues.get(this.settings.wagerDlqName),
          MessageBody: message.Body ?? '',
          MessageGroupId: message.Attributes?.['MessageGroupId'] ?? 'dead-letters',
          // Same SQS message id -> same dedup id: a crash between this send and
          // the delete below cannot put the message twice in the DLQ.
          MessageDeduplicationId: message.MessageId ?? `${reason}-${receiveCount}`,
          MessageAttributes: {
            deadLetterReason: { DataType: 'String', StringValue: reason },
            deadLetterDetail: { DataType: 'String', StringValue: detail.slice(0, 1_000) || '-' },
            sourceMessageId: { DataType: 'String', StringValue: message.MessageId ?? '-' },
            receiveCount: { DataType: 'Number', StringValue: String(receiveCount) },
          },
        }),
      );
      await this.ack(message);
      this.metrics.deadLettered(reason);
      this.metrics.sqsMessage(this.settings.wagerQueueName, 'dead_lettered');
      this.logger.error('message moved to the dead-letter queue', { reason, receiveCount, detail: detail.slice(0, 300) });
      return 'DEAD_LETTERED';
    } catch (error) {
      // Leave it in the source queue: it comes back after the visibility timeout
      // and the queue redrive policy is the final safety net.
      this.logger.error('could not dead-letter message', { reason, error: describe(error) });
      return 'RETRY';
    }
  }

  private async sampleDlqDepth(): Promise<void> {
    try {
      const output = await this.client.send(
        new GetQueueAttributesCommand({
          QueueUrl: await this.queues.get(this.settings.wagerDlqName),
          AttributeNames: ['ApproximateNumberOfMessages'],
        }),
      );
      this.metrics.dlqDepth?.set(Number(output.Attributes?.ApproximateNumberOfMessages ?? 0));
    } catch {
      // sampling is best effort
    }
  }
}
