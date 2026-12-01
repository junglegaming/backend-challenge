# Arquitetura

Este documento explica **por que** o serviço é como é: as decisões, o que cada uma garante, o que custa e o que fica de fora. As referências a seções (§) apontam para o enunciado em [`docs/CHALLENGE.md`](docs/CHALLENGE.md).

## 1. Visão geral

```mermaid
flowchart LR
  P[Provedor] -->|HTTP + Idempotency-Key| GW[nginx :8080]
  P -->|WagerTransactionRequested| Q[(wager-transactions.fifo)]
  GW --> I1 & I2 & I3
  Q --> I1 & I2 & I3
  subgraph I1 [instância 1..3]
    direction TB
    C[controller / consumidor SQS] --> UC[SubmitWagerTransactionUseCase]
    UC --> TX{{"1 transação SQL<br/>inbox · lock da wallet · transação · saldo · ledger · outbox"}}
    R[relay da outbox] --> TX2{{"FOR UPDATE SKIP LOCKED"}}
    W[resolvedor de referências] --> TX
  end
  TX --> PG[(PostgreSQL)]
  TX2 --> PG
  R --> E[(wagering-events.fifo)]
  Q -. falha permanente / tentativas esgotadas .-> DLQ[(wager-transactions-dlq.fifo)]
```

Todas as instâncias são iguais e executam todos os papéis (`APP_ROLES`). **Não existe coordenação em memória entre elas.** Tudo o que precisa ser único ou ordenado é decidido pelo PostgreSQL: lock de linha, constraints e triggers. A fila e o gateway são otimizações, não garantias.

## 2. Camadas e dependências

| Camada | Conteúdo | Depende de |
|---|---|---|
| `src/domain` | `Money`, `Wallet` (aggregate root), `WalletLedgerEntry`, `WagerTransaction`, `WagerSettlementService`, `InboxMessage`, `OutboxMessage`, `IntegrationEvent` e os eventos | nada (nem NestJS, nem ORM) |
| `src/application` | casos de uso, portas (`UnitOfWork`, repositórios, `Clock`, `IdGenerator`, `EventPublisher`, `Metrics`, `AppLogger`), hash de idempotência, erros da aplicação | domínio |
| `src/infrastructure` | MikroORM, SQS, HTTP (NestJS), logs, métricas, workers, composição | aplicação e domínio |

- **Construtores privados e factories:** `create`/`open`/`from` validam, e `rehydrate` reconstrói o estado persistido **sem** revalidar transições (§6.0).
- **Casos de uso sem framework:** são classes simples, sem decorators. O NestJS só faz a composição (factory providers), o ciclo de vida e o HTTP.
- **Sem mocks do domínio:** os testes unitários exercitam o domínio de verdade. Os testes de integração usam a aplicação inteira contra PostgreSQL e SQS reais.

## 3. Modelo de domínio

### Money

- **Representação:** inteiro de **centavos em `bigint`**, imutável (`Object.freeze`). Soma, subtração e comparação são exatas por construção: `0.10 + 0.20 = 0.30`, e valores acima de `Number.MAX_SAFE_INTEGER` continuam exatos.
- **Por que não uma biblioteca de decimal:** com escala fixa de 2 casas e só adição e subtração, inteiro em centavos é a representação mais simples que é exata. Não traz dependência nem modo de arredondamento para configurar.
- **Contrato de entrada (`Money.from`):** só aceita string em `^(0|[1-9]\d*)(\.\d{1,2})?$`. Rejeita `NaN`, `Infinity`, notação científica, sinal, zeros à esquerda, `.5`, `1.`, vírgula, dígitos não ASCII, mais de 2 casas, número JSON (`25` em vez de `"25.00"`) e mais de 18 dígitos inteiros (o limite de `NUMERIC(20,2)`). **Nada é arredondado:** o que tem precisão demais é recusado.
- **Normalização:** `"25"` e `"25.5"` são aceitos e normalizados para `"25.00"` e `"25.50"`. A saída tem sempre 2 casas.
- **Valores negativos:** existem só como resultado intermediário (`negate`, `subtract`, a diferença da reconciliação). Nunca entram pelo contrato.
- **Moedas:** o modelo é multi-moeda (formato ISO-4217, 3 letras). Operar entre moedas diferentes lança `CurrencyMismatchError`. Wallets de um mesmo jogador em moedas diferentes são independentes.
- **Persistência:** `NUMERIC(20,2)` e moeda em coluna separada. O driver devolve string (`"975.00"`), que vai direto para `Money.from`. O valor nunca passa por `number`.

### Wallet (aggregate root)

- **Únicas formas de mudar o saldo:** `debit` e `credit`. Cada movimento cria **um** `WalletLedgerEntry` dentro do aggregate (`pullUncommittedEntries`), e o repositório grava saldo e lançamentos juntos. Não existe caminho no código que altere o saldo sem gerar lançamento.
- **Versão:**
  - `version` começa em **1** na abertura, e o crédito de `OPENING` não incrementa;
  - sobe exatamente 1 a cada mudança de saldo;
  - `LOSS` e transações rejeitadas não mexem na versão.
- **Ledger como sequência:** cada lançamento carrega a versão que produziu (`walletVersion`). Isso transforma o ledger numa sequência contígua por wallet, que é o que permite as garantias do schema (§7) e o cursor estável da paginação.
- **Guardas:** `canDebit` e `canCredit` existem para o settlement decidir o `failureCode`. `debit` e `credit` repetem a verificação e lançam erro se forem chamados indevidamente.

### WalletLedgerEntry

Sem campos mutáveis e sem métodos de transição; a instância é congelada. `create` valida `balanceBefore ± money = balanceAfter`, valor positivo, saldos não negativos e moeda única.

### WagerTransaction: máquina de estados

| de \ para | `PENDING_REFERENCE` | `PROCESSED` | `REJECTED` | `FAILED` |
|---|:-:|:-:|:-:|:-:|
| `PENDING` | ✓ | ✓ | ✓ | ✓ |
| `PENDING_REFERENCE` | ✓ (nova tentativa) | ✓ | ✓ | ✓ |
| `PROCESSED` / `REJECTED` / `FAILED` | ✗ | ✗ | ✗ | ✗ |

Transição a partir de estado terminal lança `InvalidTransactionStateError`, que é erro de programação. O banco repete a regra: um trigger recusa `UPDATE` de linha terminal.

- **`PENDING` nunca é gravado.** O processamento é síncrono: a transação nasce `PENDING` em memória e chega a um estado final, ou a `PENDING_REFERENCE`, antes do commit. O estado existe no modelo e no schema para um futuro modo de aceite assíncrono (202 imediato e processamento pela fila).
- **`OPENING`** só é criado por `WagerTransaction.createOpening`, com provider `_internal`. Ids de provedor externo não podem começar com `_`, e o tipo `OPENING` é recusado na API e na fila.
- **`balanceAfter`:** guarda o saldo observado no momento em que a transação chegou ao estado atual. É o que permite ao replay devolver "o resultado original, incluindo o saldo observado naquele momento" (§7, regra 7). Está na moeda da wallet, que pode ser diferente da moeda da operação numa rejeição `CURRENCY_MISMATCH`.

### WagerSettlementService

Serviço de domínio sem estado. Recebe a transação, a wallet **já travada**, a referência (se houver) e a informação de reversão prévia, e aplica as regras **numa ordem fixa**. Assim, uma operação que viola várias regras recebe sempre o mesmo `failureCode`:

1. dono e moeda da wallet (`WALLET_PLAYER_MISMATCH`, `CURRENCY_MISMATCH`);
2. referência: ausente → `PENDING_REFERENCE`; não terminal → espera; não processada, de tipo, escopo ou valor errado, ou já revertida → rejeição;
3. efeito no saldo: débito sem saldo (`INSUFFICIENT_FUNDS` para aposta, `REVERSAL_INSUFFICIENT_FUNDS` para reversão), crédito acima do limite (`BALANCE_LIMIT_EXCEEDED`).

### Inbox, Outbox e eventos

- `InboxMessage`: chave `(consumerName, messageId)`, gravada na mesma transação dos efeitos.
- `OutboxMessage.enqueue(event)`: o id da mensagem é o `eventId`. `scheduleRetry` aplica backoff exponencial (1 s até 5 min) **sem limite de tentativas**, porque evento não publicado é dado perdido.
- `IntegrationEvent<T>`: classe abstrata. Cada evento é uma subclasse com `eventType` e `version` fixados no tipo, e `data` é JSON estável com `MoneyProps`.

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive `LOSS` e `OPENING` |
| `WalletBalanceChanged` | um por lançamento no ledger, ou seja, só quando o saldo muda |
| `WagerTransactionRejected` | rejeição de negócio, inclusive o esgotamento da espera por referência |
| `WagerTransactionPendingReference` | na primeira vez que uma referência falta (as novas tentativas não geram evento) |
| `WagerTransactionFailed` | falha permanente registrada (além do mínimo pedido, para `FAILED` ser tão observável quanto `REJECTED`) |

**`aggregateId` é sempre o `walletId`.** A wallet é a fronteira de consistência, então quem particiona por `aggregateId` recebe o fluxo de cada wallet ordenado. Os eventos também carregam `walletVersion`, o que torna uma projeção independente da ordem de chegada (veja o `BalanceProjector` nos testes).

## 4. Regras de negócio e interpretações adotadas

O enunciado pede que interpretações adicionais sejam documentadas (§7):

1. **Uma transação é revertida no máximo uma vez, por qualquer tipo de reversão.** A regra 4 diz "pelo mesmo tipo de operação". Mas `REFUND` e `ROLLBACK` do mesmo `BET` devolveriam a aposta duas vezes, um crédito duplicado. Por isso o índice único parcial é por `reference_transaction_id`, sem o tipo. O `ROLLBACK` de um `REFUND` continua permitido (ele reverte o `REFUND`, não o `BET`).
2. **`WIN` e `LOSS` podem referenciar o `BET` da rodada** (opcional). Quando referenciam, valem as mesmas regras: referência processada, mesmo provider, jogador, wallet, moeda e rodada; se a referência faltar, espera. `BET` não pode ter referência.
3. **Valores:** `BET`, `WIN`, `REFUND` e `ROLLBACK` exigem valor > 0; `LOSS` aceita 0. `REFUND` e `ROLLBACK` exigem valor **igual** ao da referência.
4. **Referência resolvida por provedor:** `(providerId, referenceExternalTransactionId)`. A mesma string de outro provedor é outra transação, e por isso fica esperando.
5. **Referência que existe mas ainda espera** pela própria referência (por exemplo, `ROLLBACK` de um `REFUND` cujo `BET` não chegou): a dependente continua esperando, **sem consumir** o limite de "não encontrada". A espera da referência é limitada, então a da dependente também é. Se a referência for rejeitada, a dependente vira `REFERENCE_NOT_PROCESSED`.
6. **Wallet inexistente** na transação: 422 `WALLET_NOT_FOUND`, sem gravar (não há wallet a que a linha pertença). Na fila, a mensagem vai para a DLQ.
7. **Chave de idempotência por provedor:** a unicidade é `(provider_id, idempotency_key)`, porque provedores diferentes não coordenam suas chaves. O mesmo `externalTransactionId` com **outra** chave é conflito (`EXTERNAL_TRANSACTION_ID_REUSED`): o id externo identifica a operação, e reusá-lo sob outra chave é erro do provedor.
8. **Rejeição é terminal sob a chave.** Reenviar uma aposta rejeitada por saldo devolve a mesma rejeição. Uma nova tentativa do jogador é uma nova operação, com novo `externalTransactionId`.
9. **`WIN` de um `BET` já revertido é aceito.** O serviço garante a contabilidade e não arbitra a regra do jogo. Fica registrado como decisão consciente.

## 5. Concorrência

**Estratégia: lock pessimista por wallet, guarda otimista de versão e constraints no schema.**

```
BEGIN (READ COMMITTED)
  [SQS] INSERT inbox ... ON CONFLICT DO NOTHING    -- duplicata? fim (se a outra transação estiver
                                                   -- em andamento, o PG espera o desfecho dela)
  SELECT idempotência (sem lock)                   -- replay barato, sem tocar no lock
  SELECT ... FROM wallets WHERE id = $1 FOR UPDATE -- LockMode.PESSIMISTIC_WRITE
  SELECT idempotência de novo                      -- fecha a corrida entre pedidos idênticos
  SELECT referência / reversão prévia
  -- domínio decide
  INSERT wager_transactions
  UPDATE wallets SET ... WHERE id = $1 AND version = $esperada   -- 0 linhas => conflito
  INSERT wallet_ledger_entries
  INSERT outbox_messages
COMMIT  -- constraint triggers conferem saldo == ledger
```

- **Unidade de concorrência = linha da wallet.** Não há lock global. Wallets diferentes nunca esperam umas pelas outras.
- **Por que pessimista e não otimista com retry:** numa wallet quente (o cenário da §8 e o "hot wallet" da avaliação), o otimista gera uma tempestade de conflitos e retries, com latência imprevisível e risco de esgotar as tentativas. O lock de linha forma uma fila ordenada no próprio PostgreSQL, a latência degrada de forma previsível (medida em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md)) e não existe caminho de "desistir por contenção". A transação que segura o lock é curta (cerca de 6 comandos, sem I/O externo).
- **Defesa em profundidade:**
  - o `UPDATE` exige a versão lida, então mesmo um caller que esquecesse o lock não causaria lost update;
  - `UNIQUE (wallet_id, wallet_version)` no ledger;
  - `CHECK (balance >= 0)`;
  - triggers de consistência no commit.
- **Ordem de locks fixa: wallet primeiro, depois linhas de transação.** O submit e o resolvedor de referências seguem a mesma ordem. Cada operação toca uma única wallet, então não existe ciclo de espera, e portanto não há deadlock.
- **Duas checagens de idempotência:** a primeira, sem lock, responde replays sem disputar a wallet. A segunda, sob o lock, enxerga o commit de um pedido idêntico que chegou junto. Em `READ COMMITTED` cada comando tem um snapshot novo. Por isso, quando a busca por `externalTransactionId` encontra uma transação com a **mesma** chave, ela é tratada como replay: o pedido concorrente fez commit entre as duas consultas. Essa corrida foi achada pelo teste de 50 envios paralelos.
- **Corridas que sobram:** a mesma chave com payloads de wallets diferentes trava wallets diferentes, e uma delas leva `unique_violation`. A violação é traduzida para `ConcurrencyConflictError` e retentada até 5 vezes com jitter. Na nova tentativa, a linha vencedora já está commitada, e o resultado vira replay ou conflito 409. Deadlock e falha de serialização (40P01/40001) seguem o mesmo caminho.
- **`lock_timeout` de 5 s** (configurável na conexão): esperar mais que isso numa wallet vira 503 `TRANSIENT_FAILURE` no HTTP e retry com backoff na fila. `statement_timeout` e `idle_in_transaction_session_timeout` limitam o resto.

## 6. Idempotência

- **`Idempotency-Key` é obrigatório e é a fonte da verdade.** Recomendação: `"{providerId}:{externalTransactionId}"`. No SQS a chave vem em `data.idempotencyKey`.
- **`payloadHash` = `hex(SHA-256(JSON canônico))`** dos campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money{amount,currency}` (normalizado) e `referenceExternalTransactionId` (omitido quando ausente). JSON canônico significa:
  - chaves ordenadas por unidade UTF-16 em todos os níveis;
  - sem espaços;
  - membros `undefined` omitidos.

  Para os tipos usados aqui (strings e objetos), a saída coincide com o RFC 8785 (JCS). A chave, os headers e os metadados do envelope (`messageId`, `occurredAt`, `correlationId`) **não** entram no hash.
- **Mesma chave e mesmo hash:** replay com o mesmo status HTTP e o mesmo corpo, mais `idempotentReplay: true`. A transação ainda pode ter evoluído: uma `PENDING_REFERENCE` resolvida depois passa a ser respondida como `PROCESSED`, com o saldo observado quando foi aplicada.
- **Mesma chave e hash diferente:** 409 `IDEMPOTENCY_KEY_REUSED`, nunca replay.
- **SQS:** além da chave, há a inbox por `(consumerName, messageId)`, gravada na mesma transação dos efeitos. Uma redelivery (ack perdido, crash, visibility timeout) vira `DUPLICATE_MESSAGE` e é confirmada sem reprocessar. O mesmo `messageId` com corpo diferente vai para a DLQ (`INBOX_PAYLOAD_MISMATCH`).
- **Nada disso fica em memória:** toda decisão de idempotência é uma consulta ao banco protegida por constraint única.

## 7. Schema: as garantias no banco

O schema está em duas migrations versionadas e **reversíveis** (`up` e `down`, testadas em up → down total → up):

- [`Migration20260801000000_InitialSchema`](src/infrastructure/persistence/migrations/Migration20260801000000_InitialSchema.ts): tabelas, chaves, checks e índices;
- [`Migration20260801000100_IntegrityTriggers`](src/infrastructure/persistence/migrations/Migration20260801000100_IntegrityTriggers.ts): funções e triggers.

| Garantia | Onde é imposta |
|---|---|
| uma wallet por `playerId` e `currency` | `UNIQUE (player_id, currency)` |
| saldo nunca negativo | `CHECK (balance >= 0)` nas wallets; `CHECK` nos saldos do ledger |
| idempotência e unicidade de id externo | `UNIQUE (provider_id, idempotency_key)`, `UNIQUE (provider_id, external_transaction_id)` |
| no máximo um lançamento por transação e wallet | `UNIQUE (transaction_id, wallet_id)` |
| reversão única | índice único parcial `(reference_transaction_id) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')` |
| aritmética de cada lançamento | `CHECK ((CREDIT AND after = before + amount) OR (DEBIT AND after = before - amount))` |
| lançamento na moeda da wallet | FK composta `(wallet_id, currency) → wallets (id, currency)` |
| ledger append-only | trigger recusa `UPDATE`, `DELETE` e `TRUNCATE` (SQLSTATE 23001) |
| ledger encadeado e contíguo | trigger `BEFORE INSERT`: `balance_before` igual ao `balance_after` anterior e versão anterior + 1 |
| versão sobe 1 por mudança de saldo, e nunca sozinha | trigger nas wallets |
| **saldo materializado igual ao último lançamento** (versão e valor) | *constraint trigger* `DEFERRABLE INITIALLY DEFERRED`, conferido no `COMMIT` |
| lançamento só para transação `PROCESSED` que move saldo, com mesmo valor e direção coerente com o tipo (inverso da referência no `ROLLBACK`) | *constraint trigger* deferida no ledger |
| transação `PROCESSED` que move saldo tem seu lançamento | *constraint trigger* deferida nas transações |
| transação terminal imutável; campos de identidade imutáveis | trigger `BEFORE UPDATE` |
| wallets e transações nunca são apagadas | triggers `BEFORE DELETE` e `TRUNCATE` |
| formatos e estados válidos | `CHECK` de `kind`, `status`, moeda ISO, hash SHA-256, `failure_code` se e somente se `REJECTED`/`FAILED`, `processed_at` se e somente se `PROCESSED`, referência obrigatória em `REFUND`/`ROLLBACK`… |

As constraints deferidas são o que torna "toda alteração de saldo tem um lançamento correspondente (e vice-versa)" uma **propriedade do banco**: um `UPDATE wallets SET balance = …` manual, sem lançamento, falha no commit. Os testes em `test/integration/schema.test.ts` provam cada linha da tabela escrevendo SQL direto, sem passar pela aplicação. As violações usam SQLSTATE padrão (23514/23001) com o nome da constraint, e a aplicação as classifica como falha permanente.

**Índices:**
- parcial `(next_reference_attempt_at) WHERE status = 'PENDING_REFERENCE'` (para o worker);
- parcial `(provider_id, reference_external_transaction_id) WHERE status = 'PENDING_REFERENCE'` (dependentes de uma referência);
- parcial `(next_attempt_at, seq) WHERE published_at IS NULL` (a outbox pendente, que permanece pequena).

**Ids:** UUIDv7 (`Bun.randomUUIDv7()`), ordenados no tempo, então inserções caem no fim dos índices B-tree.

## 8. MikroORM

O MikroORM é a opção preferencial do enunciado e foi o escolhido (v7):

- **Unit of work e transações:** `UnitOfWork.run` faz `em.fork()` (identity map isolado por operação) e depois `em.transactional(fn, { isolationLevel })`. O nível é `READ COMMITTED` em geral e `REPEATABLE READ` somente leitura na reconciliação.
- **Locks:** `findOne(Wallet, { id }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })` (`refresh` para nunca responder do identity map) e `find(Outbox, …, { lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE })`, que vira `FOR UPDATE SKIP LOCKED`.
- **Mapeamento:** registros sem comportamento definidos por `EntitySchema`, sem decorators no domínio. Repositórios convertem registro em domínio via `rehydrate`. Money em `DecimalType('string')` sobre `NUMERIC(20,2)` e versões em `BigIntType('number')`.
- **Escrita:** comandos explícitos (`insert`, `insertMany`, `nativeUpdate` com guarda de versão) em ordem determinística. Num sistema financeiro, cada SQL de escrita é deliberado e lido em revisão. O *change tracking* do unit of work é usado onde ele simplifica: o relay altera os registros gerenciados da outbox e o `flush` gera os `UPDATE`s.
- **Migrations:** escritas à mão (o schema faz parte da avaliação), registradas em `migrationsList`, sem descoberta por arquivo. Rodam por `scripts/migrate.ts` (`up`, `down`, `status`).
- **Sessão Postgres:** `lock_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout` e `application_name` são passados ao pool. Toda conexão já nasce configurada, sem `SET LOCAL` por transação.
- **Erros:** o PostgreSQL devolve SQLSTATE e nome de constraint, e [`database-errors.ts`](src/infrastructure/persistence/database-errors.ts) traduz para:
  - **transitório:** conexão, `lock_timeout`, `statement_timeout`, shutdown do servidor;
  - **corrida retentável:** deadlock, serialização, violação única conhecida;
  - **permanente:** demais violações de integridade, exceções de dados e erros de trigger.

## 9. Mensageria (SQS)

O consumidor ([`sqs-wager-consumer.ts`](src/infrastructure/messaging/sqs-wager-consumer.ts)):

- usa **o mesmo caso de uso** do HTTP, com o contexto de inbox;
- faz **long polling** com N pollers por instância. Mensagens de um mesmo `MessageGroupId` são processadas em ordem, e grupos diferentes (wallets) em paralelo. Se uma mensagem vai para retry, as seguintes do grupo naquele lote são devolvidas à fila para não passarem na frente;
- faz o **ack (DeleteMessage) só depois do commit**. Morrer entre o commit e o ack resulta numa redelivery, que a inbox transforma em no-op. Isso é testado com SIGKILL real.

**Classificação de erros:**

| Situação | Exemplo | Ação |
|---|---|---|
| desfecho de negócio | `PROCESSED`, `REJECTED`, `PENDING_REFERENCE` | ack |
| duplicata | mesma `messageId` já processada | ack (`sqs_messages_total{outcome="duplicate"}`) |
| transitório | banco fora, `lock_timeout`, fault injection | `ChangeMessageVisibility` com backoff exponencial e jitter (`base·2^(n-1)`, teto em `SQS_RETRY_MAX_SECONDS`); na tentativa `SQS_MAX_ATTEMPTS`, DLQ com `RETRIES_EXHAUSTED` |
| permanente | JSON ou envelope inválido, valor inválido, conflito de idempotência, wallet inexistente, `FAILED` | DLQ imediata com `deadLetterReason`, `deadLetterDetail`, `receiveCount` e `sourceMessageId` |

**DLQ:** o envio usa o `MessageId` original como chave de deduplicação, então um crash entre o envio à DLQ e o delete não duplica a dead letter. A redrive policy da fila (`maxReceiveCount = 10`) é só uma rede de segurança para uma mensagem que derruba o processo antes de qualquer decisão.

**SIGTERM:**
1. o readiness passa a responder 503;
2. o long polling é abortado;
3. as mensagens já em processamento terminam (commit e ack);
4. as que foram recebidas mas não começaram voltam à fila na hora (`VisibilityTimeout=0`);
5. relay e resolvedor terminam o lote corrente;
6. o servidor HTTP fecha, depois os pools.

Há um prazo de segurança (`SHUTDOWN_TIMEOUT_MS`). Tudo isso é testado com SIGTERM real e fila cheia.

## 10. Transactional outbox

- **Gravação atômica:** a linha da outbox é escrita na mesma transação da mudança. O evento existe se, e somente se, a mudança foi commitada, então **nunca há publicação antes do commit**.
- **Relay em cada instância:** reivindica um lote com `FOR UPDATE SKIP LOCKED` (ordem `next_attempt_at, seq`), publica e marca o lote na **mesma** transação. Relays concorrentes dividem o trabalho e nunca pegam a mesma linha; o teste com dois publicadores verifica sobreposição zero.
- **Publicação em faixas paralelas:** cada wallet cai sempre na mesma faixa, e cada faixa é enviada em ordem, então o paralelismo não reordena os eventos de uma wallet dentro do lote. A melhoria veio do teste de carga; veja [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).
- **Falha ao publicar:** `scheduleRetry` aplica backoff (1 s → 5 min), sem desistir.

**Crash:**

| Momento do crash | O que acontece | Teste |
|---|---|---|
| depois do commit, antes de publicar | a linha continua pendente; outra instância publica | `outbox.test.ts` (SIGKILL) |
| depois de reivindicar, antes de publicar | a conexão morre, o PG aborta a transação, os locks somem e outra instância publica | `outbox:crash-before-publish` |
| depois de publicar, antes de marcar | outra instância publica de novo (at-least-once) | `outbox:crash-after-publish` |

**Duplicatas são seguras:** `MessageDeduplicationId = eventId` faz o FIFO descartar republicações dentro de 5 minutos. Fora dessa janela, ou com um broker sem deduplicação, o consumidor deduplica pelo `eventId`. O teste usa um projetor com inbox para mostrar que o efeito é aplicado uma vez mesmo quando a duplicata passa pelo broker.

**Ordem:** os eventos de uma wallet nascem em ordem (sob o lock) e saem na ordem de `seq`. Com relays concorrentes, dois lotes podem publicar eventos da mesma wallet fora de ordem. A ordem é *best effort*, e por isso os eventos carregam `walletVersion` para o consumidor ordenar.

## 11. Referências fora de ordem

- **Espera:** uma transação cuja referência não existe é gravada `PENDING_REFERENCE` com `next_reference_attempt_at`, e a resposta é 202 com o evento `WagerTransactionPendingReference`.
- **Worker:** o resolvedor roda em todas as instâncias e pega candidatas que:
  - já venceram o backoff, **ou**
  - cuja referência acabou de chegar a um estado terminal (`EXISTS` pelo índice de dependentes). Assim, a dependente é liquidada em milissegundos depois da referência, sem esperar o backoff.
- **Processamento de cada candidata:** sob o lock da wallet, com nova verificação depois do lock (outro worker pode ter resolvido) e com o mesmo `WagerSettlementService` do caminho síncrono.
- **Backoff e limite:** `500 ms · 2^(n-1)`, com teto de 60 s e **12 tentativas**, o que dá uma janela total de cerca de 5 min. O motivo da janela:
  - a referência atrasa porque a mensagem dela está em retry ou presa no grupo FIFO;
  - com `SQS_MAX_ATTEMPTS=5` e backoff até 60 s, o pior caso de redelivery da referência é bem menor que 5 min;
  - passar disso significa que ela não vem, e o provedor merece uma resposta definitiva.

  Esgotado o limite, a transação vira `REJECTED` com `REFERENCE_NOT_FOUND` e o evento `WagerTransactionRejected` é publicado. Tudo é configurável por variável de ambiente; os testes usam 4 tentativas e 100–400 ms.

## 12. Taxonomia de falhas

O `failureCode` é gravado em transações `REJECTED` e `FAILED` e é estável: nomes nunca mudam, só novos são adicionados. O catálogo fica em [`failure-code.ts`](src/domain/wagering/failure-code.ts).

| `failureCode` | Status | Significado | Provedor |
|---|---|---|---|
| `INSUFFICIENT_FUNDS` | REJECTED | `BET` maior que o saldo | desiste (nova aposta exige novo id) |
| `REVERSAL_INSUFFICIENT_FUNDS` | REJECTED | `ROLLBACK` de `WIN` ou `REFUND` já gasto deixaria saldo negativo | escala (incidente operacional) |
| `CURRENCY_MISMATCH` | REJECTED | moeda da operação diferente da wallet | corrige o payload |
| `WALLET_PLAYER_MISMATCH` | REJECTED | jogador não é dono da wallet | corrige o payload |
| `BALANCE_LIMIT_EXCEEDED` | REJECTED | crédito estouraria o limite representável | escala |
| `REFERENCE_NOT_FOUND` | REJECTED | referência não chegou na janela | desiste |
| `REFERENCE_NOT_PROCESSED` | REJECTED | referência existe, mas foi rejeitada ou falhou | desiste |
| `REFERENCE_KIND_NOT_ALLOWED` | REJECTED | tipo da referência inválido para a operação | corrige o payload |
| `REFERENCE_SCOPE_MISMATCH` | REJECTED | referência de outro jogador, wallet, moeda ou rodada | corrige o payload |
| `REFERENCE_AMOUNT_MISMATCH` | REJECTED | reversão parcial (fora de escopo) | corrige o payload |
| `REFERENCE_ALREADY_REVERSED` | REJECTED | referência já revertida | desiste (já está feito) |
| `PROCESSING_FAILED` | FAILED | erro permanente de infraestrutura, gravado à parte para auditoria | escala |

Erros que **não** viram transação, porque não há o que gravar, usam `error.code` com status HTTP próprio:
- `VALIDATION_FAILED`, `INVALID_MONEY`, `REFERENCE_REQUIRED`, `REFERENCE_NOT_ALLOWED`, `SELF_REFERENCE`, `NON_POSITIVE_AMOUNT`, `UNSUPPORTED_KIND`, `INVALID_CURSOR` → 400;
- `IDEMPOTENCY_KEY_REUSED`, `EXTERNAL_TRANSACTION_ID_REUSED`, `WALLET_ALREADY_EXISTS` → 409;
- `WALLET_NOT_FOUND` → 422 no corpo da transação, 404 na URL;
- `TRANSIENT_FAILURE`, `CONCURRENCY_CONFLICT` → 503, com `Retry-After`;
- `PERMANENT_FAILURE`, `INTERNAL_ERROR` → 500.

**`FAILED` na prática:** quando a transação SQL falha por motivo permanente (por exemplo, um trigger de integridade dispara), tudo dela é desfeito. Numa **nova** transação, a operação é gravada como `FAILED` com `PROCESSING_FAILED` e o evento `WagerTransactionFailed`, sem tocar no saldo. Replays recebem a mesma resposta (500). Pela fila, a mensagem vai para a DLQ. O teste `atomicity.test.ts` força isso com um trigger de teste.

## 13. Observabilidade

- **Logs:**
  - JSON (pino, escrita síncrona, para a última linha antes de um crash não se perder);
  - contexto por `AsyncLocalStorage`: `correlationId` (do header `X-Correlation-Id` ou gerado), `requestId`, `messageId`, `transactionId`, `walletId` e `providerId`, mais `instance`;
  - a redaction remove `money`, `amount`, `balance*`, `payload`, `body` e `data` mesmo se alguém tentar logar;
  - os erros de trigger citam ids, nunca valores.
- **Métricas Prometheus:** listadas no README. Cobrem:
  - transações por status e `failureCode`;
  - duplicatas (replay e inbox);
  - retries;
  - mensagens em DLQ (contador e profundidade amostrada);
  - conflitos de lock (timeouts, deadlocks, versão, corridas de unicidade) e **tempo de espera pelo lock da wallet**;
  - lag da outbox (idade do pendente mais antigo e atraso de publicação);
  - latência de processamento;
  - reconciliações divergentes.
- **Health:** `/health/live` (processo) e `/health/ready` (`select 1` e `GetQueueAttributes`, com timeout de 2 s cada; 503 no shutdown).
- **Reconciliação:** recalcula Σcrédito − Σdébito, a quebra de cadeia (`LAG()`) e a correspondência entre o último lançamento e a wallet (versão e saldo), num único snapshot `REPEATABLE READ` somente leitura. Assim, escrita concorrente não gera falsa divergência, e nenhum lock é tomado. **Divergência não é corrigida:** é logada (sem valores), contada em `wagering_reconciliation_divergences_total` e devolvida com `consistent: false`. Como os triggers tornam a divergência impossível pela aplicação, o teste a provoca desligando triggers como superusuário (`session_replication_role = replica`).

## 14. Autenticação (decisão: não implementar agora)

Autenticação não pontua e competiria com o núcleo financeiro (§2), por isso ficou fora desta entrega. O que existe:

- **Ponto de extensão no código:** o `ProviderAuthGuard` é global e delega para a porta `ProviderAuthenticator`. O padrão `AllowAllAuthenticator` trata todos como anônimos. As rotas `@Public()` (health e métricas) nunca passam pelo autenticador. O controller já impede que um provedor autenticado aja em nome de outro `providerId`.
- **Desenho que eu adotaria:**
  - **Keycloak** (OIDC), um *client* confidencial por provedor, com fluxo `client_credentials`;
  - o guard valida o JWT (assinatura via JWKS em cache, `iss`, `aud`, `exp`) e mapeia o `azp`/`client_id` para `providerId`;
  - o `providerId` do token deve coincidir com o do payload, senão 403;
  - abertura de wallet e reconciliação exigem um papel de operador (realm role `wallet-operator`);
  - na fila, o canal é interno e confiável (§2), mas o `providerId` da mensagem continua sujeito às regras de domínio, por exemplo referência resolvida por provedor;
  - Keycloak entraria no Compose como mais um serviço, com o realm importado.

## 15. Testes

São 256 testes, que rodam em cerca de 50 s. Os detalhes de cada arquivo estão no README.

- **Unitários:** domínio e regras puras, sem infraestrutura.
- **Integração e concorrência:** a aplicação real contra PostgreSQL e LocalStack em containers.
  - **Isolamento:** banco próprio por arquivo, clonado de um template migrado, e filas próprias por teste. Os arquivos nunca interferem entre si.
  - **Paralelismo real:** requisições simultâneas numa instância (cada uma com conexão e transação próprias) e **3 processos separados** (`Bun.spawn`) disputando as mesmas wallets e a mesma fila.
  - **Crash de verdade:** pontos de falha determinísticos (`FAULT_INJECTION`, desligados em produção) matam o processo com SIGKILL exatamente entre o commit e o ack, e antes ou depois de publicar. O SIGTERM é real.
  - **Invariante final:** todo arquivo termina com `assertLedgerInvariants`, em SQL independente: saldo igual à soma do ledger, sem saldo negativo, versões, cadeia, um lançamento por transação aplicada e reversão única.

## 16. Limitações e próximos passos

- **LocalStack sem persistência:** reiniciar o container recria as filas vazias. A durabilidade do broker não é demonstrada; a da outbox é, porque está no PostgreSQL.
- **Wallet quente:** o throughput é limitado pela serialização no lock da linha (medido no teste de carga). Para wallets de casa ou de jackpot, as saídas seriam particionar o saldo em sub-contas ou agrupar movimentos.
- **Ordem dos eventos** entre relays concorrentes é *best effort* (§10). Ordem estrita exigiria particionar o relay por wallet, com advisory lock por agregado.
- **Retenção:** inbox e outbox publicada crescem sem limite. Precisariam de um job de limpeza (inbox mais antiga que a retenção máxima do SQS, 14 dias; outbox publicada há mais de N dias).
- **Partidas dobradas** (contrapartida da casa) não foram implementadas; o ledger já suporta, porque a unicidade é `(transaction_id, wallet_id)`.
- **Redrive da DLQ:** não há ferramenta para devolver mensagens à fila depois de corrigidas.
- **Banco único:** não há sharding nem réplica de leitura; as consultas e a reconciliação usam o primário.
- **Autenticação:** ponto de extensão apenas (§14).
- **Relógio:** o backoff e o vencimento usam o relógio de cada instância; uma diferença de relógio entre instâncias só antecipa ou atrasa um retry.
