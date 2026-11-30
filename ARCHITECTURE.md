# Architecture

## Stack deviation

O enunciado prescreve Bun/TypeScript/NestJS, MikroORM ou TypeORM. Esta implementação usa **Java 21 + Spring Boot 3.4 + JPA/Hibernate + Flyway**. A modelagem de domínio, as invariantes e as garantias transacionais foram preservadas; o que mudou foi apenas o mecanismo de entrega (Spring Beans em vez de NestJS providers).

## Visão geral

```
HTTP / SQS  ->  Use cases  ->  PostgreSQL (Flyway)  ->  Outbox publisher -> SQS
                   |              |
                   +--------------+
             uma única transação SQL
```

A unidade de concorrência é `walletId`. Toda alteração financeira adquire `SELECT ... FOR UPDATE` na linha da wallet antes de calcular o novo saldo, gravar o ledger e registrar eventos na outbox.

## Decisões principais

### Money

`BigDecimal` com escala fixa 2, imutável, com factories `from`/`rehydrate`/`zero`. A persistência usa `NUMERIC(19,2)`. Nenhum `float`, `double` ou tipo numérico de JSON é usado em contrato financeiro; `amount` trafega sempre como string decimal.

### Wallet e ledger

`Wallet.debit/credit` retornam um `WalletLedgerEntry` imutável já com `balanceBefore` e `balanceAfter`. O banco reforça a invariante com:

- `CHECK (balance >= 0)` em `wallets`;
- `CHECK` aritmético em `wallet_ledger_entries`;
- `UNIQUE (transaction_id, wallet_id)`;
- trigger que impede `UPDATE`/`DELETE` no ledger.

`version` increments only when balance changes.

### Idempotência

Existem duas camadas complementares:

1. **HTTP**: `UNIQUE (idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` mais `payload_hash` SHA-256 de JSON canônico (chaves ordenadas recursivamente). Mesma key + hash diferente retorna 409.
2. **SQS**: tabela `inbox_messages` com chave primária `(consumer_name, message_id)`. O registro é inserido com `saveAndFlush` dentro da mesma transação do efeito financeiro e marcado como processado antes do commit. Duplo recebimento concorrente é resolvido pela constraint do banco; o perdedor faz rollback e faz ack como duplicata.

### Concorrência

`WalletJpaRepository.findByIdForUpdate` usa `PESSIMISTIC_WRITE`. A double-check de idempotência acontece depois do lock para evitar duas transações com a mesma key. `ProcessPendingReferencesUseCase` e `OutboxPublisher` usam `FOR UPDATE SKIP LOCKED`, permitindo múltiplas instâncias sem lock global.

### Referências fora de ordem

`REFUND`/`ROLLBACK` sem referência disponível são gravados como `PENDING_REFERENCE` com `next_retry_at`. Um scheduler reprocessa em backoff exponencial (máximo 60s, 6 tentativas) e, ao esgotar, grava `REJECTED` com `REFERENCE_NOT_FOUND` e publica o evento de rejeição.

### Outbox

Wallet, ledger, inbox e outbox são gravados na mesma transação SQL. O publisher roda em transação separada, com `SKIP LOCKED`, `MessageDeduplicationId = outbox.id` e `MessageGroupId = aggregateId`. Se o processo morrer entre o commit financeiro e a publicação, outra instância publica; duplicata na fila é segura para o consumidor porque o `eventId` é estável.

### Falhas SQS

- **Negócio/comando inválido**: ack; a transação terminal e o evento de rejeição já estão persistidos.
- **Transitório** (`DataAccessException`, SQS indisponível): não faz ack; visibility timeout devolve a mensagem.
- **Concorrência** (`PessimisticLockingFailureException`): métrica de lock conflict + retry.
- **Permanente/não tratado**: após `maxReceiveCount`, envia para a DLQ e faz ack. Envelope malformado vai direto para a DLQ.
- No `SIGTERM`, o poller para de buscar novas mensagens; mensagens em andamento terminam ou retornam por visibilidade.

### Autenticação

Não implementada. README abre essa opção desde que documentada. O ponto de extensão é o filtro HTTP (`CorrelationIdFilter`) e os use cases, onde um `AuthGuard`/`ProviderIdentityPort` pode validar o `providerId` antes de `ProcessWagerTransactionUseCase`. Mensagens SQS são tratadas como canal interno confiável, mas `providerId`, `playerId`, `walletId` e moeda continuam validados domínio adentro.

## Observabilidade

- Logs estruturados JSON via `logstash-logback-encoder`, com `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId` e `eventId` no MDC quando disponíveis. Payloads financeiros completos não são logados.
- Métricas Micrometer: transações por status/kind, duplicatas, conflitos de idempotência, latência, divergência de reconciliação, outbox pendente/publicado/retries/lag, retries e DLQ do SQS e conflitos de lock.
- `/health/live` e `/health/ready` (PostgreSQL + SQS) sem autenticação; actuator expõe health/metrics/prometheus.

## Limitações conhecidas

- `LOSS` não gera ledger nem altera saldo, conforme o enunciado.
- Reconciliação apenas reporta divergência; não corrige saldo automaticamente.
- Double-entry bookkeeping não foi implementado (diferencial opcional).
- Teste de carga não incluído.
- O pool do scheduler Spring é single-thread por instância; a escalabilidade vem de múltiplas instâncias + `SKIP LOCKED`, não de paralelismo local.

## Como executar

```bash
docker compose up -d
./mvnw spring-boot:run
./mvnw test
./mvnw verify
```

`verify` executa `*IT.java` e `*ConcurrencyTest.java` com Testcontainers (PostgreSQL + LocalStack reais).
