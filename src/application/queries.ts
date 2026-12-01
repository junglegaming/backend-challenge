import type { WagerTransaction } from '../domain/wagering/wager-transaction';
import type { Wallet } from '../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../domain/wallet/wallet-ledger-entry';
import { InvalidCursorError, TransactionNotFoundError, WalletNotFoundError } from './errors';
import type { UnitOfWork } from './ports/unit-of-work';

export const MAX_LEDGER_PAGE_SIZE = 200;

export interface LedgerPage {
  readonly entries: readonly WalletLedgerEntry[];
  readonly nextCursor: string | null;
}

interface CursorPayload {
  readonly w: string;
  readonly v: number;
}

/**
 * Opaque keyset cursor: base64url of {walletId, walletVersion}. Ledger entries
 * are immutable and walletVersion is unique per wallet, so pages never skip
 * or repeat entries even while new ones are appended.
 */
export function encodeLedgerCursor(walletId: string, walletVersion: number): string {
  return Buffer.from(JSON.stringify({ w: walletId, v: walletVersion } satisfies CursorPayload)).toString('base64url');
}

export function decodeLedgerCursor(walletId: string, cursor: string): number {
  try {
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>;
    if (payload.w === walletId && Number.isSafeInteger(payload.v) && (payload.v ?? 0) > 0) {
      return payload.v as number;
    }
  } catch {
    // falls through
  }
  throw new InvalidCursorError();
}

export class WalletQueries {
  constructor(private readonly uow: UnitOfWork) {}

  getWallet(walletId: string): Promise<Wallet> {
    return this.uow.run(
      async (scope) => {
        const wallet = await scope.wallets.findById(walletId);
        if (wallet === undefined) {
          throw new WalletNotFoundError(walletId);
        }
        return wallet;
      },
      { readOnly: true },
    );
  }

  getLedgerPage(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    const beforeVersion = cursor === undefined ? undefined : decodeLedgerCursor(walletId, cursor);
    return this.uow.run(
      async (scope) => {
        if ((await scope.wallets.findById(walletId)) === undefined) {
          throw new WalletNotFoundError(walletId);
        }
        const rows = await scope.ledger.listPage(walletId, { beforeVersion, limit: limit + 1 });
        const entries = rows.slice(0, limit);
        const last = entries.at(-1);
        return {
          entries,
          nextCursor: rows.length > limit && last !== undefined ? encodeLedgerCursor(walletId, last.walletVersion) : null,
        };
      },
      { readOnly: true },
    );
  }
}

export class TransactionQueries {
  constructor(private readonly uow: UnitOfWork) {}

  getById(transactionId: string): Promise<WagerTransaction> {
    return this.uow.run(
      async (scope) => {
        const transaction = await scope.transactions.findById(transactionId);
        if (transaction === undefined) {
          throw new TransactionNotFoundError({ transactionId });
        }
        return transaction;
      },
      { readOnly: true },
    );
  }

  getByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    return this.uow.run(
      async (scope) => {
        const transaction = await scope.transactions.findByExternalId(providerId, externalTransactionId);
        if (transaction === undefined) {
          throw new TransactionNotFoundError({ providerId, externalTransactionId });
        }
        return transaction;
      },
      { readOnly: true },
    );
  }
}
