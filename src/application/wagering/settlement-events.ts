import {
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/messaging/events';
import type { IntegrationEvent } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import type { SettlementOutcome } from '../../domain/wagering/wager-settlement.service';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { IdGenerator } from '../ports/system';

export interface EventOrigin {
  readonly correlationId: string;
  readonly causationId?: string | undefined;
  readonly occurredAt: Date;
}

/**
 * Integration events for one settlement, already wrapped as outbox messages.
 *
 *   PROCESSED          -> WagerTransactionProcessed (+ WalletBalanceChanged if money moved)
 *   REJECTED           -> WagerTransactionRejected
 *   PENDING_REFERENCE  -> WagerTransactionPendingReference (first attempt only)
 */
export function settlementEvents(
  ids: IdGenerator,
  origin: EventOrigin,
  transaction: WagerTransaction,
  wallet: Wallet,
  outcome: SettlementOutcome,
): OutboxMessage[] {
  const ctx = () => ({ ...origin, eventId: ids.next() });
  const events: IntegrationEvent<unknown>[] = [];
  switch (outcome.type) {
    case 'PROCESSED':
      events.push(WagerTransactionProcessed.from(transaction, wallet, ctx()));
      if (outcome.entry !== undefined) {
        events.push(WalletBalanceChanged.from(wallet, outcome.entry, ctx()));
      }
      break;
    case 'REJECTED':
      events.push(WagerTransactionRejected.from(transaction, ctx()));
      break;
    case 'PENDING_REFERENCE':
      if (transaction.referenceAttempts === 1) {
        events.push(WagerTransactionPendingReference.from(transaction, ctx()));
      }
      break;
  }
  return events.map((event) => OutboxMessage.enqueue(event));
}

export function failureEvents(ids: IdGenerator, origin: EventOrigin, transaction: WagerTransaction): OutboxMessage[] {
  return [OutboxMessage.enqueue(WagerTransactionFailed.from(transaction, { ...origin, eventId: ids.next() }))];
}
