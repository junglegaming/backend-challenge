# Teste de carga

```bash
docker compose up -d --build --wait     # 3 instâncias + nginx + PostgreSQL + LocalStack
bun run test:load                       # gera test/load/results/<id>.md
```

Parâmetros por variável de ambiente: `LOAD_VUS`, `LOAD_DURATION_SECONDS`, `LOAD_WALLETS`, `LOAD_HOT_VUS`, `LOAD_HOT_DURATION_SECONDS`, `LOAD_SQS_MESSAGES`, `LOAD_BASE_URL`, `LOAD_METRICS_URLS`, `LOAD_DATABASE_URL`. Código: [`test/load/load-test.ts`](../test/load/load-test.ts).

## Ambiente

| | |
|---|---|
| Máquina | MacBook Pro Apple M3 Pro (12 núcleos), 18 GiB RAM, macOS (Darwin 27.2) |
| Containers | Docker Desktop 28.4 (VM com 12 CPUs e 8 GiB) |
| Serviço | 3 instâncias (Bun 1.4.5, pool de 20 conexões cada) atrás de nginx 1.29 (`least_conn`, keep-alive) |
| Banco | PostgreSQL 18.4 (container, `max_connections=300`, `shared_buffers=256MB`, resto padrão) |
| Fila | LocalStack 4.11.1 (SQS) |
| Cliente | o script de carga, **na mesma máquina** que tudo o resto |

## Metodologia

Usuários virtuais (VUs) em laço fechado: cada um só envia a próxima requisição quando recebe a resposta da anterior. Cada requisição é cronometrada no cliente, passando pelo nginx.

- **Fase A, distribuída:** 64 VUs por 30 s sobre 200 wallets (saldo inicial 10.000,00). Cada VU escolhe:
  - 65% `BET` numa wallet aleatória;
  - 20% `WIN` referenciando o último `BET` do próprio VU;
  - 5% `LOSS`;
  - 5% `ROLLBACK` desse `BET`;
  - 5% **replay exato** de uma requisição anterior (mesma chave e mesmo payload).
- **Fase B, hot wallet:** a mesma mistura, com 32 VUs por 15 s numa **única** wallet. É o pior caso para a estratégia de lock por wallet.
- **Fase C, fila:** 3.000 mensagens `WagerTransactionRequested` (`BET`) enviadas ao SQS em lotes de 10, com `MessageGroupId` = wallet (200 grupos). Mede-se o tempo até a última estar commitada e a latência de cada mensagem, do envio aceito pelo SQS até o `processed_at` no banco.
- **Métricas do serviço:** `/metrics` de cada instância é lido antes e depois. Daí saem os conflitos de concorrência, os retries e a espera pelo lock da wallet (quantis estimados dos buckets, como o `histogram_quantile` do PromQL). O lag da outbox é amostrado a cada segundo (máximo entre instâncias), e o atraso de publicação é calculado no banco (`published_at - occurred_at` de cada evento).
- **Prova de consistência:** depois da carga, espera-se a outbox esvaziar e não sobrar `PENDING_REFERENCE`. Então **todas** as wallets são reconciliadas pela API, e um SQL independente compara cada saldo com a soma do seu ledger.
- **O que conta como erro:** falha de rede, 5xx, 400 e 409. Rejeição de negócio (422) é desfecho esperado e aparece separada nos desfechos.

## Resultados

Duas rodadas com os mesmos parâmetros. Entre elas mudou **uma coisa**: o relay da outbox passou a publicar em paralelo (detalhes na análise).

### HTTP (ms, do lado do cliente)

| Rodada | Fase | Requisições | req/s | p50 | p95 | p99 | máx | Erros |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | A distribuída | 41.076 | 1.367,8 | 40,4 | 91,8 | 162,6 | 352,9 | 0,00% |
| 1 | B hot wallet | 7.577 | 503,6 | 48,6 | 209,3 | 336,0 | 801,4 | 0,00% |
| 2 | A distribuída | 40.231 | 1.339,5 | 42,3 | 89,4 | 133,4 | 398,9 | 0,00% |
| 2 | B hot wallet | 9.235 | 614,2 | 44,9 | 169,0 | 228,8 | 298,5 | 0,00% |

Desfechos da rodada 2:
- **Fase A:** 38.314 `PROCESSED` e 1.917 replays `PROCESSED`.
- **Fase B:** 1.962 `PROCESSED` e 98 replays. Houve 4.838 `REJECTED: INSUFFICIENT_FUNDS` e 315 replays deles: a wallet esvazia porque as apostas superam os ganhos. Houve também 2.022 `REJECTED: REFERENCE_NOT_PROCESSED`: são `WIN`, `LOSS` e `ROLLBACK` de apostas que tinham sido rejeitadas.

### Fila (fase C)

| Rodada | Envio de 3.000 msgs | Todas commitadas | Vazão | Latência envio → commit (p50 / p95 / p99) |
|---|---:|---:|---:|---|
| 1 | 4,8 s | 5,3 s | 563,8 msg/s | 10 / 467 / 618 ms |
| 2 | 4,5 s | 5,1 s | 587,7 msg/s | 8 / 284 / 469 ms |

### Concorrência e outbox

| Rodada | Espera pelo lock da wallet (p50 / p95 / p99) | Conflitos de concorrência | Retries | Atraso de publicação da outbox (p50 / p95 / p99 / máx) | Lag máximo amostrado |
|---|---|---:|---:|---|---:|
| 1 | — (métrica criada depois) | 0 | 0 | 3.462 / 6.949 / 7.534 / 7.639 ms | ≈ 7,5 s¹ |
| 2 | 3,7 / 60,3 / 169,2 ms | 0 | 0 | 584 / 1.254 / 1.589 / 1.723 ms | 1,3 s |

¹ Na rodada 1, o script somava o gauge das 3 instâncias e reportou 22,4 s, o triplo do real. O valor real coincide com o atraso máximo medido no banco (7,6 s). O script foi corrigido para pegar o máximo entre instâncias.

### Consistência

Nas duas rodadas, **201 de 201 wallets reconciliadas como consistentes** e **0 wallets** com saldo diferente da soma do ledger.

## Análise

1. **Correção sob carga.** Foram cerca de 60 mil operações por rodada, incluindo replays, reversões e muitas requisições disputando a mesma wallet. O resultado: zero erros, zero saldo negativo e todas as wallets reconciliadas. É a mesma invariante checada nos testes automatizados, agora sob carga real.
2. **Wallets distribuídas, cerca de 1.350 req/s com p99 entre 130 e 160 ms.** O teto aqui não é a lógica de negócio. Cada operação faz cerca de 8 comandos SQL numa transação, num PostgreSQL de container, e cliente, nginx, 3 instâncias, banco e LocalStack dividem os mesmos núcleos. Os números são um **piso**, não uma capacidade de produção.
3. **Hot wallet, 500 a 600 req/s numa única wallet. Este é o custo conhecido da estratégia.**
   - O lock de linha **serializa** a wallet, e cada operação segura o lock por cerca de 1,6 ms (1 / 614 s). Com 32 VUs na fila, a espera pelo lock fica em p95 de 60 ms e p99 de 170 ms, e explica quase toda a latência da fase B.
   - **Conflitos e retries ficaram em zero de propósito:** com lock pessimista, a contenção vira espera ordenada, não erro. A escolha foi latência previsível e nenhum "desisti por contenção".
   - Se uma wallet real precisasse de mais que isso (casa, jackpot), o caminho seria particionar o saldo em sub-contas ou agregar movimentos. Isso está registrado no `ARCHITECTURE.md`.
4. **Iteração motivada pela carga: a outbox.**
   - **Sintoma:** na rodada 1, a vazão de entrada (cerca de 1.400 req/s, ou cerca de 2.800 eventos/s) superou a do relay. Os eventos chegaram a esperar 7,6 s para ser publicados. Nada se perdeu (a outbox drenou logo depois), mas o atraso era alto.
   - **Causa:** cada relay enviava os lotes de 10 ao SQS **em sequência**.
   - **Correção:** o publicador passou a usar 4 "faixas" paralelas, com cada wallet sempre na mesma faixa (o que preserva a ordem dos eventos de uma wallet), e o lote padrão subiu para 100.
   - **Resultado na rodada 2:** p50 de 0,58 s, p99 de 1,6 s e lag máximo de 1,3 s, sem mudar o throughput HTTP. Esse atraso é o tempo entre o commit e a publicação, não afeta a resposta ao provedor, e baixa ajustando `OUTBOX_PUBLISH_LANES` e `OUTBOX_BATCH_SIZE`.
5. **Fila, cerca de 590 msg/s com 3 instâncias de 2 pollers cada.** O FIFO limita o paralelismo a um consumidor por grupo (wallet). A cauda da latência (p95 de 284 ms) é quase toda tempo de fila durante a rajada de envio de 4,5 s; a mediana é 8 ms. O LocalStack é um emulador em processo único, então esse número diz tanto sobre ele quanto sobre o serviço.

## Limitações do experimento

- É **uma** rodada por configuração, curta (30 s e 15 s), sem repetição nem intervalo de confiança. Serve para comparar e achar gargalos, não para afirmar capacidade.
- Tudo roda **numa máquina só** (cliente incluído), num Docker Desktop. A disputa de CPU entre gerador de carga e serviço infla as latências.
- O LocalStack não reproduz a latência nem os limites do SQS real (por exemplo, a cota de mensagens por segundo do FIFO).
- Não há teste de longa duração (*soak*), então vazamento de memória ou crescimento de tabelas (inbox e outbox sem limpeza, veja a seção 16 do `ARCHITECTURE.md`) não foram avaliados.
- O PostgreSQL usa a configuração quase padrão, sem tuning.
