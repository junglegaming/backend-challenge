# Distributed Wagering Processor

Serviço financeiro que processa `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` vindos de provedores de jogos, por HTTP e por SQS. O serviço continua correto quando as mensagens chegam **duplicadas**, **fora de ordem** ou ao **mesmo tempo em várias instâncias**, e quando processos morrem no meio do caminho.

| Documento | Conteúdo |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | decisões, trade-offs, interpretações das regras, taxonomia de falhas e limitações |
| [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md) | teste de carga: ambiente, metodologia, resultados e análise |
| [`docs/CHALLENGE.md`](docs/CHALLENGE.md) | enunciado original do desafio |

**Stack:** Bun 1.4 · TypeScript estrito · NestJS 12 · MikroORM 7 · PostgreSQL 18 · AWS SQS (LocalStack 4.11) · Docker Compose · pino · Prometheus (prom-client) · zod.

## Garantias, em uma frase cada

- **Dinheiro exato:** `Money` guarda centavos em `bigint`. Os contratos usam string decimal com 2 casas e o banco usa `NUMERIC(20,2)`. Nenhum `number` toca em dinheiro.
- **Concorrência:** cada operação trava a linha da wallet (`SELECT … FOR UPDATE`). Isso serializa a mesma wallet entre todas as instâncias sem bloquear as outras, e o `UPDATE` ainda é protegido por versão.
- **Invariantes no schema:**
  - saldo nunca negativo;
  - ledger append-only e encadeado;
  - reversão única;
  - transação terminal imutável;
  - saldo materializado igual ao último lançamento, conferido por *constraint triggers* no `COMMIT`.
- **Idempotência persistente:** `Idempotency-Key` mais um `payloadHash` (SHA-256 de JSON canônico). O replay devolve a resposta original, com o mesmo status HTTP. Payload diferente com a mesma chave é conflito (409). No SQS existe também uma inbox por `(consumerName, messageId)`.
- **Atomicidade:** inbox, transação, saldo, ledger e outbox vão numa única transação SQL. O ack da mensagem SQS só acontece depois do commit.
- **Eventos:** a transactional outbox é publicada por um relay com `FOR UPDATE SKIP LOCKED`. Funciona com vários publicadores, a entrega é at-least-once e o `eventId` serve de chave de deduplicação.
- **Falhas:**
  - erro transitório tem retry com backoff exponencial;
  - mensagem inválida ou conflitante vai para a DLQ com o motivo anexado;
  - erro permanente vira `FAILED`, que é auditável;
  - no SIGTERM, o consumidor termina o que está processando e devolve o resto à fila.

## Como rodar

Pré-requisitos: **Docker** (Compose v2) e **Bun 1.4.x** (`brew install oven-sh/bun/bun` ou `curl -fsSL https://bun.sh/install | bash`).

### Stack completa (3 instâncias atrás de um gateway)

```bash
docker compose up -d --build --wait
```

| Serviço | Endereço |
|---|---|
| gateway (nginx, `least_conn` entre as instâncias) | http://localhost:8080 |
| instâncias `app-1`, `app-2`, `app-3` (acesso direto, útil para `/metrics`) | http://localhost:3001 · 3002 · 3003 |
| LocalStack (SQS) | http://localhost:4566 |
| PostgreSQL (`wagering`/`wagering`) | `localhost:55432` |

O serviço `migrate` aplica as migrations antes de as instâncias subirem. As filas são criadas por [`infra/localstack/init-queues.sh`](infra/localstack/init-queues.sh). Para um tour guiado pelas garantias principais, rode contra a stack no ar:

```bash
bun install && bun run demo
```

### Desenvolvimento local (aplicação fora do Docker)

```bash
bun install
bun run infra:up          # só PostgreSQL + LocalStack
cp .env.example .env
bun run migration:up
bun run dev               # http://localhost:3000, com --watch
```

## Testes

Os testes de integração e de concorrência usam **PostgreSQL e LocalStack reais**. Nenhum dos dois é substituído por mock. Cada arquivo de teste ganha um banco próprio (clonado de um template já migrado) e filas próprias, então os arquivos não interferem entre si.

```bash
bun run infra:up
bun test                  # 256 testes, cerca de 50 s
bun run test:unit         # só domínio e regras puras, sem infraestrutura (< 1 s)
bun run test:integration
bun run test:concurrency
bun run typecheck
```

| Requisito (seção 13) | Onde |
|---|---|
| `Money`, `Wallet`, regras de cada operação, conflito de moeda, payload divergente | `test/unit/**` |
| migrations (up/down/up) e constraints | `test/integration/schema.test.ts` |
| atomicidade entre wallet, ledger, inbox e outbox | `test/integration/atomicity.test.ts` |
| inbox, redelivery, retry, DLQ, ordem FIFO | `test/integration/sqs-consumer.test.ts` |
| publicadores concorrentes, crash antes e depois de publicar | `test/integration/outbox.test.ts` |
| contrato HTTP completo, reconciliação, paginação | `test/integration/api.test.ts` |
| 50 envios paralelos, saldo disputado (seção 8), wallets em paralelo | `test/concurrency/single-instance.test.ts` |
| 3 processos simultâneos, worker morto entre o commit e o ack | `test/concurrency/multi-instance.test.ts` |
| SIGKILL e SIGTERM no meio do tráfego, reinício do cluster, prova de consistência | `test/concurrency/restart.test.ts` |

Todos os testes de integração e concorrência terminam verificando, em SQL independente do código, que `wallet.balance` é igual ao saldo reconstruído pelo ledger (mais cadeia, versões e reversões). Veja `test/support/invariants.ts`.

### Teste de carga

```bash
docker compose up -d --build --wait
bun run test:load         # parâmetros por env: LOAD_VUS, LOAD_DURATION_SECONDS, LOAD_WALLETS, LOAD_SQS_MESSAGES...
```

Os resultados e a análise estão em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

## API

A autenticação não foi implementada, como o desafio permite (veja `ARCHITECTURE.md` › Autenticação). O ponto de extensão é o `ProviderAuthGuard`. Os endpoints de health e `/metrics` são abertos.

| Método e rota | Descrição | Respostas |
|---|---|---|
| `POST /wallets` | abre uma wallet; saldo inicial > 0 gera um `OPENING` no ledger | 201, 400, 409 |
| `GET /wallets/:walletId` | wallet (saldo, versão) | 200, 400, 404 |
| `GET /wallets/:walletId/ledger?cursor=&limit=50` | ledger, mais recente primeiro, cursor opaco e estável | 200, 400, 404 |
| `POST /wallets/:walletId/reconciliation` | saldo materializado vs. ledger, sem corrigir nada | 200, 404 |
| `POST /wagering/transactions` (header `Idempotency-Key`) | submete uma operação | 201, 202, 400, 409, 422, 500, 503 |
| `GET /wagering/transactions/:transactionId` | transação pelo id interno | 200, 400, 404 |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | transação pelo id do provedor | 200, 400, 404 |
| `GET /health/live` · `GET /health/ready` | processo vivo · PostgreSQL e SQS alcançáveis (503 durante o shutdown) | 200 / 503 |
| `GET /metrics` | métricas Prometheus | 200 |

### Status HTTP: um código por situação

| Código | Situação | O que o provedor faz |
|---|---|---|
| **201** | `PROCESSED`, aplicada | nada |
| **202** | `PENDING_REFERENCE`, aceita e esperando a transação referenciada | consulta depois, ou reenvia a mesma chave |
| **400** | payload ou header inválido (`VALIDATION_FAILED`, `INVALID_MONEY`, `REFERENCE_REQUIRED`…) | corrige o request |
| **404** | recurso da URL não existe | — |
| **409** | conflito de idempotência (`IDEMPOTENCY_KEY_REUSED`, `EXTERNAL_TRANSACTION_ID_REUSED`) ou `WALLET_ALREADY_EXISTS` | não reenvia; usa outra chave e outro id |
| **422** | rejeição de negócio: corpo com `status: "REJECTED"` e `failureCode`; também `WALLET_NOT_FOUND` | segue o `failureCode` (`ARCHITECTURE.md` › Taxonomia) |
| **500** | `FAILED`, falha permanente registrada para auditoria | não reenvia; escala |
| **503** | falha transitória (banco fora, lock timeout…), com `Retry-After` | reenvia **a mesma** chave |

O replay devolve **o mesmo status e o mesmo corpo** da primeira resposta, com `idempotentReplay: true` e o header `Idempotent-Replayed: true`.

```bash
# abrir uma wallet
curl -s localhost:8080/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

# apostar (troque WALLET_ID)
curl -s localhost:8080/wagering/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"WALLET_ID","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# {"transactionId":"…","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}
```

Formato de erro, igual em todos os endpoints:

```json
{ "error": { "code": "IDEMPOTENCY_KEY_REUSED", "message": "…", "retryable": false, "details": { "transactionId": "…" } },
  "correlationId": "01a22df9-de83-758c-97f4-2b4371608b5f" }
```

## SQS

| Fila | Uso |
|---|---|
| `wager-transactions.fifo` | comandos de entrada (`WagerTransactionRequested`, formato da seção 10 do enunciado) |
| `wager-transactions-dlq.fifo` | dead letters, com os atributos `deadLetterReason`, `deadLetterDetail`, `receiveCount` e `sourceMessageId` |
| `wagering-events.fifo` | eventos de integração publicados pela outbox (`MessageGroupId` = wallet, `MessageDeduplicationId` = `eventId`) |

Recomendação aos produtores: `MessageGroupId = walletId`, para que a ordem por wallet seja preservada pelo broker. A correção, porém, não depende disso. Para enviar uma mensagem à mão:

```bash
aws --endpoint-url http://localhost:4566 --region us-east-1 sqs send-message \
  --queue-url http://localhost:4566/queue/us-east-1/000000000000/wager-transactions.fifo \
  --message-group-id WALLET_ID --message-deduplication-id msg-123 \
  --message-body '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{…}}'
```

## Observabilidade

- **Logs JSON** (pino) com `correlationId`, `requestId`, `messageId`, `transactionId`, `walletId`, `providerId` e `instance`, propagados por `AsyncLocalStorage`. Valores monetários e payloads são removidos (redaction), mesmo que alguém tente logá-los.
- **Métricas** (`GET /metrics`):
  - transações por status, tipo e `failureCode` (`wagering_transactions_total`);
  - replays (`wagering_idempotent_replays_total`);
  - duplicatas da inbox (`wagering_inbox_duplicates_total`);
  - conflitos de idempotência (`wagering_idempotency_conflicts_total`);
  - retries (`wagering_retries_total`);
  - conflitos de lock (`wagering_concurrency_conflicts_total`);
  - espera pelo lock da wallet (`wagering_wallet_lock_wait_seconds`);
  - latência (`wagering_processing_duration_seconds`);
  - mensagens SQS por desfecho (`sqs_messages_total`);
  - DLQ (`sqs_dead_lettered_total`, `sqs_dlq_messages`);
  - outbox (`outbox_lag_seconds`, `outbox_pending_messages`, `outbox_publish_delay_seconds`);
  - reconciliação (`wagering_reconciliation_divergences_total`).
- **Health:** `/health/live` (processo) e `/health/ready` (PostgreSQL + SQS, e 503 assim que o SIGTERM chega).

## Configuração

Todas as variáveis são validadas com zod na inicialização ([`src/infrastructure/config/app-config.ts`](src/infrastructure/config/app-config.ts)). As principais:

| Variável | Padrão | |
|---|---|---|
| `DATABASE_URL` | — | obrigatória |
| `APP_ROLES` | `api,consumer,outbox-relay,reference-resolver` | o que esta instância executa |
| `DB_POOL_MAX` · `DB_LOCK_TIMEOUT_MS` · `DB_STATEMENT_TIMEOUT_MS` | 20 · 5000 · 15000 | |
| `AWS_ENDPOINT_URL` | — | LocalStack: `http://localhost:4566` |
| `SQS_MAX_ATTEMPTS` · `SQS_RETRY_BASE_SECONDS` · `SQS_RETRY_MAX_SECONDS` | 5 · 1 · 60 | retry com backoff antes da DLQ |
| `SQS_POLLERS` · `SQS_VISIBILITY_TIMEOUT_SECONDS` | 2 · 30 | |
| `REFERENCE_MAX_ATTEMPTS` · `REFERENCE_RETRY_BASE_MS` · `REFERENCE_RETRY_MAX_MS` | 12 · 500 · 60000 | janela de cerca de 5 min para a referência chegar |
| `OUTBOX_POLL_INTERVAL_MS` · `OUTBOX_BATCH_SIZE` · `OUTBOX_PUBLISH_LANES` | 250 · 100 · 4 | lanes publicam em paralelo, cada agregado sempre na mesma lane |
| `SHUTDOWN_TIMEOUT_MS` | 25000 | prazo do shutdown gracioso |

## Estrutura

```
src/
  domain/            Money, Wallet, WalletLedgerEntry, WagerTransaction, WagerSettlementService,
                     InboxMessage, OutboxMessage, IntegrationEvent e eventos; sem framework e sem ORM
  application/       casos de uso, portas (UnitOfWork, repositórios, Clock, Metrics…), idempotência, erros
  infrastructure/
    persistence/     MikroORM (EntitySchema + mappers), unit of work, migrations, tradução de erros do PG
    messaging/       cliente SQS, consumidor, publicador da outbox
    http/            controllers, presenters, filtro de erros, contexto de requisição, guard de auth
    observability/   logs, métricas, health
    workers/         loop de polling do relay e do resolvedor de referências
    nest/            composição (módulo Nest, ciclo de vida, shutdown)
scripts/             migrate.ts, demo.ts
test/                unit · integration · concurrency · load · support
infra/               init das filas (LocalStack) e gateway (nginx)
```

## Comandos

| Comando | |
|---|---|
| `bun run migration:up` / `migration:down` / `migration:status` | migrations versionadas e reversíveis (`down -- --all` reverte tudo) |
| `bun run infra:up` / `infra:down` | PostgreSQL + LocalStack (`down` apaga os volumes) |
| `bun run stack:up` | stack completa com build |
| `bun run demo` | tour guiado contra a stack |
| `bun run typecheck` | `tsc --noEmit` em modo estrito |
