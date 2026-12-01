/**
 * Guided tour of the main guarantees against the running stack
 * (`docker compose up -d --build --wait`): `bun run demo`.
 */
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';

const BASE = process.env['DEMO_BASE_URL'] ?? 'http://localhost:8080';
const AWS = process.env['DEMO_AWS_ENDPOINT'] ?? 'http://localhost:4566';
const tag = Date.now().toString(36);

async function http(method: string, path: string, body?: unknown, key?: string) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, instance: response.headers.get('x-instance-id'), body: (await response.json()) as any };
}

function step(title: string, result: { status: number; instance: string | null; body: any }) {
  const body = result.body;
  // Transaction lookups: only the fields that tell the story.
  const shown =
    body?.kind !== undefined && body?.status !== undefined
      ? { kind: body.kind, status: body.status, failureCode: body.failureCode, balance: body.balance, referenceAttempts: body.referenceAttempts }
      : body;
  console.log(`\n# ${title}\n  HTTP ${result.status} (served by ${result.instance})\n  ${JSON.stringify(shown)}`);
}

const playerId = randomUUID();
const wallet = await http('POST', '/wallets', { playerId, initialBalance: { amount: '100.00', currency: 'BRL' } });
step('Wallet opened with 100.00 BRL (OPENING credit in the ledger)', wallet);
const walletId = wallet.body.id as string;

const bet = (id: string, amount: string, extra: Record<string, unknown> = {}) => ({
  providerId: 'provider-a',
  externalTransactionId: id,
  playerId,
  walletId,
  roundId: 'round-1',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount, currency: 'BRL' },
  ...extra,
});

const [first, second] = await Promise.all([
  http('POST', '/wagering/transactions', bet(`${tag}-a`, '80.00'), `provider-a:${tag}-a`),
  http('POST', '/wagering/transactions', bet(`${tag}-b`, '80.00'), `provider-a:${tag}-b`),
]);
step('Two 80.00 bets at the same time (section 8): first answer', first);
step('Two 80.00 bets at the same time (section 8): second answer', second);

step('Replay of the first bet (same key, same payload)', await http('POST', '/wagering/transactions', bet(`${tag}-a`, '80.00'), `provider-a:${tag}-a`));
step('Same key, different payload -> conflict', await http('POST', '/wagering/transactions', bet(`${tag}-a`, '79.00'), `provider-a:${tag}-a`));
step('Malformed amount -> 400', await http('POST', '/wagering/transactions', bet(`${tag}-c`, '1e3'), `provider-a:${tag}-c`));

const sqs = new SQSClient({ region: 'us-east-1', endpoint: AWS, credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, useQueueUrlAsEndpoint: false });
const queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions.fifo' }))).QueueUrl;
const winningBet = `${tag}-winner`;
const rollback = {
  messageId: `msg-${tag}`,
  type: 'WagerTransactionRequested',
  occurredAt: new Date().toISOString(),
  data: { ...bet(`${tag}-rb`, '20.00', { kind: 'ROLLBACK', referenceExternalTransactionId: winningBet }), idempotencyKey: `provider-a:${tag}-rb` },
};
for (const copy of ['1', '2']) {
  await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(rollback), MessageGroupId: walletId, MessageDeduplicationId: `${tag}-${copy}` }));
}
console.log('\n# ROLLBACK sent twice through SQS before the BET it reverses exists');
await Bun.sleep(1_500);
step('...it waits as PENDING_REFERENCE', await http('GET', `/providers/provider-a/wagering/transactions/${tag}-rb`));
step('The referenced BET arrives over HTTP', await http('POST', '/wagering/transactions', bet(winningBet, '20.00'), `provider-a:${winningBet}`));
await Bun.sleep(1_500);
step('...and the ROLLBACK settles exactly once', await http('GET', `/providers/provider-a/wagering/transactions/${tag}-rb`));

step('Wallet', await http('GET', `/wallets/${walletId}`));
step('Ledger (newest first)', await http('GET', `/wallets/${walletId}/ledger?limit=10`));
step('Reconciliation', await http('POST', `/wallets/${walletId}/reconciliation`));
sqs.destroy();
