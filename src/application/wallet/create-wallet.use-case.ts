import { WagerTransactionProcessed, WalletBalanceChanged } from '../../domain/messaging/events';
import type { IntegrationEvent } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import { moneyAt, type MoneyProps } from '../../domain/money/money';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletAlreadyExistsError } from '../errors';
import { canonicalJson, sha256Hex } from '../idempotency/payload-hash';
import type { AppLogger, Clock, IdGenerator } from '../ports/system';
import type { UnitOfWork } from '../ports/unit-of-work';

export interface CreateWalletCommand {
  readonly playerId: string;
  readonly initialBalance: MoneyProps;
}

/**
 * Opens a wallet. A positive initial balance becomes an internal OPENING
 * transaction with its CREDIT ledger entry, in the same SQL transaction as the
 * wallet row. Uniqueness of (playerId, currency) is enforced by the schema;
 * the pre-check only produces a friendlier error.
 */
export class CreateWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: AppLogger,
  ) {}

  async execute(command: CreateWalletCommand, context: { correlationId: string }): Promise<Wallet> {
    const initialBalance = moneyAt('initialBalance', command.initialBalance);
    try {
      const wallet = await this.uow.run(async (scope) => {
        const existing = await scope.wallets.findByPlayerAndCurrency(command.playerId, initialBalance.currency);
        if (existing !== undefined) {
          throw new WalletAlreadyExistsError(command.playerId, initialBalance.currency, existing.id);
        }

        const now = this.clock.now();
        const walletId = this.ids.next();
        const opening = initialBalance.isPositive()
          ? WagerTransaction.createOpening({
              id: this.ids.next(),
              walletId,
              playerId: command.playerId,
              money: initialBalance,
              payloadHash: sha256Hex(
                canonicalJson({
                  kind: 'OPENING',
                  walletId,
                  playerId: command.playerId,
                  money: { amount: initialBalance.amount, currency: initialBalance.currency },
                }),
              ),
              createdAt: now,
            })
          : undefined;
        const created = Wallet.open({
          id: walletId,
          playerId: command.playerId,
          initialBalance,
          openedAt: now,
          ...(opening === undefined ? {} : { opening: { entryId: this.ids.next(), transactionId: opening.id } }),
        });
        const [openingEntry] = created.peekUncommittedEntries();

        await scope.wallets.insert(created);
        if (opening !== undefined && openingEntry !== undefined) {
          opening.markProcessed(undefined, now, created.balance);
          await scope.transactions.insert(opening, { correlationId: context.correlationId, source: 'internal' });
          const ctx = () => ({ eventId: this.ids.next(), correlationId: context.correlationId, occurredAt: now });
          const events: IntegrationEvent<unknown>[] = [
            WagerTransactionProcessed.from(opening, created, ctx()),
            WalletBalanceChanged.from(created, openingEntry, ctx()),
          ];
          await scope.outbox.add(events.map((event) => OutboxMessage.enqueue(event)));
        }
        return created;
      });
      this.logger.info('wallet opened', { walletId: wallet.id, currency: wallet.currency });
      return wallet;
    } catch (error) {
      if (error instanceof WalletAlreadyExistsError && error.details['walletId'] === undefined) {
        // Lost the race on the unique constraint: point the caller at the winner.
        const winner = await this.uow.run(
          (scope) => scope.wallets.findByPlayerAndCurrency(command.playerId, initialBalance.currency),
          { readOnly: true },
        );
        throw new WalletAlreadyExistsError(command.playerId, initialBalance.currency, winner?.id);
      }
      throw error;
    }
  }
}
