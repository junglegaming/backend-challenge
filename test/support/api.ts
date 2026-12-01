import { randomUUID } from 'node:crypto';
import { uniqueSuffix } from './infra';

export interface ApiResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: T;
  readonly headers: Headers;
}

export async function call<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResponse<T>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...options.headers },
    ...(options.body === undefined ? {} : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : {}) as T, headers: response.headers };
}

export interface WalletBody {
  id: string;
  playerId: string;
  balance: { amount: string; currency: string };
  version: number;
}

export async function createWallet(baseUrl: string, amount: string, currency = 'BRL', playerId: string = randomUUID()) {
  const response = await call<WalletBody>(baseUrl, 'POST', '/wallets', {
    body: { playerId, initialBalance: { amount, currency } },
  });
  if (response.status !== 201) {
    throw new Error(`wallet creation failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

export interface WagerInput {
  readonly kind: 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';
  readonly amount: string;
  readonly currency?: string;
  readonly externalTransactionId?: string;
  readonly referenceExternalTransactionId?: string;
  readonly providerId?: string;
  readonly roundId?: string;
  readonly playerId?: string;
}

export function wagerPayload(wallet: { id: string; playerId: string }, input: WagerInput) {
  const externalTransactionId = input.externalTransactionId ?? `tx-${uniqueSuffix()}`;
  return {
    providerId: input.providerId ?? 'provider-a',
    externalTransactionId,
    playerId: input.playerId ?? wallet.playerId,
    walletId: wallet.id,
    roundId: input.roundId ?? 'round-1',
    gameId: 'fortune-chimp',
    kind: input.kind,
    money: { amount: input.amount, currency: input.currency ?? 'BRL' },
    ...(input.referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId: input.referenceExternalTransactionId }),
  };
}

export interface SubmissionBody {
  transactionId: string;
  status: string;
  failureCode?: string;
  balance: { amount: string; currency: string } | null;
  idempotentReplay: boolean;
}

export function submit(
  baseUrl: string,
  wallet: { id: string; playerId: string },
  input: WagerInput,
  idempotencyKey?: string,
) {
  const payload = wagerPayload(wallet, input);
  return call<SubmissionBody>(baseUrl, 'POST', '/wagering/transactions', {
    body: payload,
    headers: { 'Idempotency-Key': idempotencyKey ?? `${payload.providerId}:${payload.externalTransactionId}` },
  });
}

/** SQS envelope as specified in section 10 of the challenge. */
export function wagerMessage(
  wallet: { id: string; playerId: string },
  input: WagerInput,
  messageId = `msg-${uniqueSuffix()}`,
) {
  const data = wagerPayload(wallet, input);
  return {
    messageId,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: { ...data, idempotencyKey: `${data.providerId}:${data.externalTransactionId}` },
  };
}

/**
 * Runs `count` tasks with at most `limit` in flight. The test process is both
 * client and server: opening hundreds of sockets at once overflows the
 * listen backlog (128 on macOS) before the busy event loop can accept them.
 * 64 concurrent requests on one wallet is still 64 concurrent transactions.
 */
export async function inParallel<T>(count: number, limit: number, task: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count);
  let next = 0;
  const worker = async () => {
    while (next < count) {
      const index = next;
      next += 1;
      results[index] = await task(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker));
  return results;
}
