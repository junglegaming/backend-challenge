/**
 * Load test: `bun run test:load` against the Docker Compose stack
 * (`bun run stack:up`: 3 instances behind nginx on :8080).
 *
 * Phases
 *   A. distributed  LOAD_VUS virtual users over LOAD_WALLETS wallets (BET/WIN/LOSS/ROLLBACK/replays)
 *   B. hot wallet   LOAD_HOT_VUS virtual users on a single wallet
 *   C. queue        LOAD_SQS_MESSAGES messages published to SQS, timed until fully consumed
 *
 * Then waits for the system to settle and proves consistency (reconciliation
 * of every wallet + SQL invariants). Writes a Markdown report to
 * test/load/results/.
 */
import { GetQueueUrlCommand, SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, type, release } from 'node:os';

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const config = {
  baseUrl: env('LOAD_BASE_URL', 'http://localhost:8080'),
  metricsUrls: env('LOAD_METRICS_URLS', 'http://localhost:3001,http://localhost:3002,http://localhost:3003').split(','),
  databaseUrl: env('LOAD_DATABASE_URL', 'postgres://wagering:wagering@localhost:55432/wagering'),
  awsEndpoint: env('LOAD_AWS_ENDPOINT', 'http://localhost:4566'),
  queueName: env('LOAD_QUEUE_NAME', 'wager-transactions.fifo'),
  durationSeconds: Number(env('LOAD_DURATION_SECONDS', '30')),
  vus: Number(env('LOAD_VUS', '64')),
  wallets: Number(env('LOAD_WALLETS', '200')),
  hotVus: Number(env('LOAD_HOT_VUS', '32')),
  hotDurationSeconds: Number(env('LOAD_HOT_DURATION_SECONDS', '15')),
  sqsMessages: Number(env('LOAD_SQS_MESSAGES', '3000')),
};

type Kind = 'BET' | 'WIN' | 'LOSS' | 'ROLLBACK';
interface Wallet {
  id: string;
  playerId: string;
}
interface Sample {
  latencyMs: number;
  status: number;
  outcome: string;
}

const run = `load-${Date.now().toString(36)}`;
const sql = new SQL({ url: config.databaseUrl, max: 4 });

// ---------------------------------------------------------------- helpers ---

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number;
}

function summarize(samples: readonly Sample[], seconds: number) {
  const latencies = samples.map((sample) => sample.latencyMs).sort((a, b) => a - b);
  const errors = samples.filter((sample) => sample.status === 0 || sample.status >= 500 || sample.status === 409 || sample.status === 400);
  const byOutcome: Record<string, number> = {};
  for (const sample of samples) byOutcome[sample.outcome] = (byOutcome[sample.outcome] ?? 0) + 1;
  return {
    requests: samples.length,
    throughput: samples.length / seconds,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: latencies.at(-1) ?? 0,
    errors: errors.length,
    errorRate: samples.length === 0 ? 0 : errors.length / samples.length,
    byOutcome,
  };
}

async function post(path: string, body: unknown, idempotencyKey?: string): Promise<{ status: number; json: any; latencyMs: number }> {
  const startedAt = performance.now();
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      body: JSON.stringify(body),
    });
    const json = await response.json().catch(() => ({}));
    return { status: response.status, json, latencyMs: performance.now() - startedAt };
  } catch {
    return { status: 0, json: {}, latencyMs: performance.now() - startedAt };
  }
}

async function scrape(): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  for (const url of config.metricsUrls) {
    const text = await (await fetch(`${url}/metrics`)).text().catch(() => '');
    for (const line of text.split('\n')) {
      if (line.startsWith('#') || line.trim() === '') continue;
      const name = line.slice(0, line.lastIndexOf(' ')).replace(/,?instance="[^"]*"/, '').replace('{}', '');
      totals.set(name, (totals.get(name) ?? 0) + Number(line.slice(line.lastIndexOf(' ') + 1)));
    }
  }
  return totals;
}

function delta(before: Map<string, number>, after: Map<string, number>, prefix: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [name, value] of after) {
    if (name.startsWith(prefix)) {
      const diff = value - (before.get(name) ?? 0);
      if (diff > 0) result[name.slice(prefix.length) || '(total)'] = Math.round(diff);
    }
  }
  return result;
}

/** Same estimate as PromQL histogram_quantile(), over the bucket deltas of the run. */
function histogramQuantiles(before: Map<string, number>, after: Map<string, number>, name: string, quantiles: number[]): number[] {
  const buckets = [...after]
    .filter(([key]) => key.startsWith(`${name}_bucket{`))
    .map(([key, value]) => ({ le: Number(/le="([^"]+)"/.exec(key)?.[1]?.replace('+Inf', 'Infinity')), count: value - (before.get(key) ?? 0) }))
    .sort((a, b) => a.le - b.le);
  const total = buckets.at(-1)?.count ?? 0;
  return quantiles.map((q) => {
    const rank = q * total;
    let previous = { le: 0, count: 0 };
    for (const bucket of buckets) {
      if (bucket.count >= rank) {
        if (!Number.isFinite(bucket.le)) return previous.le;
        const inBucket = bucket.count - previous.count;
        return previous.le + (bucket.le - previous.le) * (inBucket === 0 ? 0 : (rank - previous.count) / inBucket);
      }
      previous = bucket;
    }
    return 0;
  });
}

function wager(wallet: Wallet, kind: Kind, amount: string, roundId: string, reference?: string) {
  const externalTransactionId = `${run}-${randomUUID()}`;
  return {
    providerId: 'load-provider',
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId,
    gameId: 'load-game',
    kind,
    money: { amount, currency: 'BRL' },
    ...(reference ? { referenceExternalTransactionId: reference } : {}),
  };
}

const amount = () => `${1 + Math.floor(Math.random() * 20)}.${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;

// ------------------------------------------------------------ virtual user ---

async function virtualUser(wallets: readonly Wallet[], until: number, samples: Sample[]) {
  let lastBet: { wallet: Wallet; body: ReturnType<typeof wager>; key: string } | undefined;
  while (Date.now() < until) {
    const roll = Math.random();
    let body: ReturnType<typeof wager>;
    let key: string;
    if (roll < 0.05 && lastBet) {
      // Exact replay of an earlier request (provider retry).
      body = lastBet.body;
      key = lastBet.key;
    } else if (roll < 0.25 && lastBet) {
      body = wager(lastBet.wallet, 'WIN', amount(), lastBet.body.roundId, lastBet.body.externalTransactionId);
      key = `load-provider:${body.externalTransactionId}`;
    } else if (roll < 0.30 && lastBet) {
      body = wager(lastBet.wallet, 'LOSS', '0.00', lastBet.body.roundId, lastBet.body.externalTransactionId);
      key = `load-provider:${body.externalTransactionId}`;
    } else if (roll < 0.35 && lastBet) {
      body = wager(lastBet.wallet, 'ROLLBACK', lastBet.body.money.amount, lastBet.body.roundId, lastBet.body.externalTransactionId);
      key = `load-provider:${body.externalTransactionId}`;
      lastBet = undefined;
    } else {
      const wallet = wallets[Math.floor(Math.random() * wallets.length)] as Wallet;
      body = wager(wallet, 'BET', amount(), `round-${randomUUID()}`);
      key = `load-provider:${body.externalTransactionId}`;
      lastBet = { wallet, body, key };
    }
    const response = await post('/wagering/transactions', body, key);
    const outcome =
      response.status === 0
        ? 'NETWORK_ERROR'
        : [response.json?.status ?? response.json?.error?.code ?? String(response.status), response.json?.failureCode]
            .filter(Boolean)
            .join(':');
    samples.push({
      latencyMs: response.latencyMs,
      status: response.status,
      outcome: response.json?.idempotentReplay ? `${outcome} (replay)` : outcome,
    });
  }
}

async function phase(name: string, wallets: readonly Wallet[], vus: number, seconds: number) {
  console.log(`> phase ${name}: ${vus} VUs x ${seconds}s on ${wallets.length} wallet(s)`);
  const samples: Sample[] = [];
  const until = Date.now() + seconds * 1_000;
  const startedAt = performance.now();
  await Promise.all(Array.from({ length: vus }, () => virtualUser(wallets, until, samples)));
  return summarize(samples, (performance.now() - startedAt) / 1_000);
}

async function createWallets(count: number, initial: string): Promise<Wallet[]> {
  const wallets: Wallet[] = [];
  for (let start = 0; start < count; start += 32) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(32, count - start) }, async () => {
        const response = await post('/wallets', { playerId: randomUUID(), initialBalance: { amount: initial, currency: 'BRL' } });
        if (response.status !== 201) throw new Error(`wallet creation failed: ${response.status}`);
        return { id: response.json.id as string, playerId: response.json.playerId as string };
      }),
    );
    wallets.push(...batch);
  }
  return wallets;
}

async function waitQuiet(timeoutMs = 120_000): Promise<number> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const [row] = await sql`
      select (select count(*) from outbox_messages where published_at is null)::int as unpublished,
             (select count(*) from wager_transactions where status = 'PENDING_REFERENCE')::int as pending`;
    if (row?.unpublished === 0 && row?.pending === 0) return Date.now() - startedAt;
    await Bun.sleep(200);
  }
  throw new Error('system did not settle');
}

// --------------------------------------------------------------------- run ---

async function main() {
  // The gateway re-resolves recreated instances within a few seconds: wait for it.
  let health: Response | undefined;
  for (let attempt = 0; attempt < 60 && !health?.ok; attempt += 1) {
    health = await fetch(`${config.baseUrl}/health/ready`).catch(() => undefined);
    if (!health?.ok) await Bun.sleep(500);
  }
  if (!health?.ok) {
    console.error(`Stack not ready at ${config.baseUrl}. Start it with: bun run stack:up`);
    process.exit(1);
  }
  const startedAt = new Date();
  const [pg] = await sql`select version() as version`;
  const before = await scrape();

  // Outbox lag sampled every second. Every instance samples the same global
  // outbox, so the gauge is read per instance and the max is kept (not summed).
  let maxLag = 0;
  const sampler = setInterval(async () => {
    for (const url of config.metricsUrls) {
      const text = await (await fetch(`${url}/metrics`)).text().catch(() => '');
      const line = text.split('\n').find((candidate) => candidate.startsWith('outbox_lag_seconds'));
      if (line !== undefined) maxLag = Math.max(maxLag, Number(line.slice(line.lastIndexOf(' ') + 1)));
    }
  }, 1_000);

  console.log(`> creating ${config.wallets} wallets`);
  const wallets = await createWallets(config.wallets, '10000.00');
  const distributed = await phase('A (distributed)', wallets, config.vus, config.durationSeconds);
  const [hotWallet] = await createWallets(1, '10000.00');
  const hot = await phase('B (hot wallet)', [hotWallet as Wallet], config.hotVus, config.hotDurationSeconds);

  // Phase C: queue throughput.
  console.log(`> phase C (SQS): ${config.sqsMessages} messages`);
  const sqs = new SQSClient({ region: 'us-east-1', endpoint: config.awsEndpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, useQueueUrlAsEndpoint: false });
  const queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: config.queueName }))).QueueUrl as string;
  const sqsTag = `${run}-sqs`;
  const sentAt = Date.now();
  const sentTimes = new Map<string, number>();
  for (let start = 0; start < config.sqsMessages; start += 10) {
    const entries = Array.from({ length: Math.min(10, config.sqsMessages - start) }, (_, offset) => {
      const wallet = wallets[(start + offset) % wallets.length] as Wallet;
      const data = { ...wager(wallet, 'BET', '1.00', `round-${randomUUID()}`), externalTransactionId: `${sqsTag}-${start + offset}` };
      return {
        Id: `e${offset}`,
        MessageGroupId: wallet.id,
        MessageDeduplicationId: `${sqsTag}-${start + offset}`,
        MessageBody: JSON.stringify({
          messageId: `${sqsTag}-${start + offset}`,
          type: 'WagerTransactionRequested',
          occurredAt: new Date().toISOString(),
          data: { ...data, idempotencyKey: `load-provider:${data.externalTransactionId}` },
        }),
      };
    });
    await sqs.send(new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: entries }));
    const now = Date.now();
    for (const entry of entries) sentTimes.set(entry.MessageDeduplicationId, now);
  }
  const publishSeconds = (Date.now() - sentAt) / 1_000;
  let consumed = 0;
  while (consumed < config.sqsMessages) {
    const [row] = await sql`select count(*)::int as count from wager_transactions where external_transaction_id like ${`${sqsTag}-%`}`;
    consumed = row?.count ?? 0;
    if (Date.now() - sentAt > 300_000) throw new Error('queue not drained in 5 minutes');
    await Bun.sleep(250);
  }
  const queueSeconds = (Date.now() - sentAt) / 1_000;
  // End to end: accepted by SQS -> committed by an instance (host and Docker VM share the clock).
  const processed = await sql`
    select external_transaction_id as id, extract(epoch from processed_at) * 1000 as at
      from wager_transactions where external_transaction_id like ${`${sqsTag}-%`}`;
  const queueLatencies = processed
    .map((row: { id: string; at: string }) => Number(row.at) - (sentTimes.get(row.id) ?? Number(row.at)))
    .sort((a: number, b: number) => a - b);

  const settleMs = await waitQuiet();
  clearInterval(sampler);
  const after = await scrape();

  // Consistency proof.
  const [mismatches] = await sql`
    select count(*)::int as count from (
      select w.id from wallets w left join wallet_ledger_entries e on e.wallet_id = w.id
       group by w.id, w.balance
      having w.balance <> coalesce(sum(case e.direction when 'CREDIT' then e.amount else -e.amount end), 0)) bad`;
  let consistent = 0;
  for (const wallet of [...wallets, hotWallet as Wallet]) {
    const report = await post(`/wallets/${wallet.id}/reconciliation`, {});
    if (report.json?.consistent === true) consistent += 1;
  }
  const [outboxDelay] = await sql`
    select percentile_cont(array[0.5, 0.95, 0.99]) within group (order by extract(epoch from published_at - occurred_at)) as p,
           max(extract(epoch from published_at - occurred_at)) as max
      from outbox_messages where occurred_at >= ${startedAt}`;

  const conflicts = delta(before, after, 'wagering_concurrency_conflicts_total');
  const lockWait = histogramQuantiles(before, after, 'wagering_wallet_lock_wait_seconds', [0.5, 0.95, 0.99])
    .map((seconds) => `${(seconds * 1000).toFixed(1)}ms`)
    .join(' / ');
  const retries = delta(before, after, 'wagering_retries_total');
  const fmt = (n: number) => n.toFixed(1);
  const row = (name: string, s: ReturnType<typeof summarize>) =>
    `| ${name} | ${s.requests} | ${fmt(s.throughput)} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.p99)} | ${fmt(s.max)} | ${(s.errorRate * 100).toFixed(2)}% |`;
  const report = `# Load test report (${startedAt.toISOString()})

## Environment
- Host: ${type()} ${release()}, ${cpus()[0]?.model ?? 'cpu'} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(0)} GiB RAM
- Bun ${Bun.version}; ${String(pg?.version).split(',')[0]}
- Target: ${config.baseUrl} (${config.metricsUrls.length} instances behind nginx)
- Phase A: ${config.vus} VUs, ${config.durationSeconds}s, ${config.wallets} wallets. Phase B: ${config.hotVus} VUs, ${config.hotDurationSeconds}s, 1 wallet. Phase C: ${config.sqsMessages} SQS messages.

## HTTP (latency in ms, client side, through nginx)
| phase | requests | req/s | p50 | p95 | p99 | max | error rate |
|---|---:|---:|---:|---:|---:|---:|---:|
${row('A distributed', distributed)}
${row('B hot wallet', hot)}

Outcomes A: ${JSON.stringify(distributed.byOutcome)}
Outcomes B: ${JSON.stringify(hot.byOutcome)}

## SQS (phase C)
- Published ${config.sqsMessages} messages in ${fmt(publishSeconds)}s; fully consumed after ${fmt(queueSeconds)}s -> **${fmt(config.sqsMessages / queueSeconds)} msg/s**
- End-to-end latency (enqueued -> committed) p50/p95/p99: ${[50, 95, 99].map((p) => `${percentile(queueLatencies, p).toFixed(0)}ms`).join(' / ')}

## Concurrency and outbox
- Wallet row-lock wait (all instances, from histogram buckets) p50/p95/p99: ${lockWait}
- Concurrency conflicts (all instances): ${JSON.stringify(conflicts)}
- Retries: ${JSON.stringify(retries)}
- Outbox publish delay (committed -> published) p50/p95/p99/max: ${[...(outboxDelay?.p ?? []), outboxDelay?.max ?? 0].map((v: number) => `${(Number(v) * 1000).toFixed(0)}ms`).join(' / ')}
- Max sampled outbox lag gauge: ${fmt(maxLag)}s; time to settle after the load: ${settleMs}ms

## Consistency
- Wallets reconciled as consistent: ${consistent}/${wallets.length + 1}
- Wallets whose stored balance differs from the ledger (SQL): ${mismatches?.count}
`;
  console.log(`\n${report}`);
  mkdirSync('test/load/results', { recursive: true });
  const file = `test/load/results/${run}.md`;
  writeFileSync(file, report);
  console.log(`report saved to ${file}`);
  await sql.close();
  if (mismatches?.count !== 0 || consistent !== wallets.length + 1) process.exit(1);
}

await main();
