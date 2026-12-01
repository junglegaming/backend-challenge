import { Money } from '../../src/domain/money/money';
import { RetryPolicy } from '../../src/domain/shared/retry-policy';
import {
  WagerTransaction,
  WagerTransactionKind,
  type CreateWagerTransactionProps,
} from '../../src/domain/wagering/wager-transaction';
import { WagerSettlementService } from '../../src/domain/wagering/wager-settlement.service';
import { Wallet } from '../../src/domain/wallet/wallet';

export const T0 = new Date('2026-07-29T15:00:00.000Z');
export const PLAYER_ID = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
export const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';

let sequence = 0;
export function nextId(prefix = 'id'): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

export function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

export function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

export function openWallet(initial = '100.00', overrides: { id?: string; playerId?: string; currency?: string } = {}): Wallet {
  const initialBalance = Money.from({ amount: initial, currency: overrides.currency ?? 'BRL' });
  const id = overrides.id ?? WALLET_ID;
  const wallet = Wallet.open({
    id,
    playerId: overrides.playerId ?? PLAYER_ID,
    initialBalance,
    openedAt: T0,
    ...(initialBalance.isPositive() ? { opening: { entryId: nextId('entry'), transactionId: nextId('opening') } } : {}),
  });
  wallet.pullUncommittedEntries();
  return wallet;
}

export function aTransaction(
  kind: WagerTransactionKind,
  amount: string,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? nextId(`ext-${kind.toLowerCase()}`);
  return WagerTransaction.create({
    id: nextId('tx'),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: 'hash',
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: brl(amount),
    createdAt: T0,
    ...overrides,
  });
}

export const referenceRetryPolicy = RetryPolicy.exponential({ baseDelayMs: 1_000, maxDelayMs: 8_000, maxAttempts: 3 });

export function settlementService(): WagerSettlementService {
  return new WagerSettlementService(referenceRetryPolicy);
}

/** Settles `tx` against `wallet` with sensible defaults for the other inputs. */
export function settle(
  tx: WagerTransaction,
  wallet: Wallet,
  options: { reference?: WagerTransaction; alreadyReversed?: boolean; at?: Date } = {},
) {
  return settlementService().settle({
    transaction: tx,
    wallet,
    reference: options.reference,
    referenceAlreadyReversed: options.alreadyReversed ?? false,
    ledgerEntryId: nextId('entry'),
    at: options.at ?? T0,
  });
}

/** Creates and settles a BET so it can be used as a reference. */
export function processedBet(wallet: Wallet, amount = '10.00', overrides: Partial<CreateWagerTransactionProps> = {}) {
  const bet = aTransaction(WagerTransactionKind.Bet, amount, overrides);
  const outcome = settle(bet, wallet);
  if (outcome.type !== 'PROCESSED') {
    throw new Error(`Expected the BET to be processed, got ${outcome.type}`);
  }
  return bet;
}
