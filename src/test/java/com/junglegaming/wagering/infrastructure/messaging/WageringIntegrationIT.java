package com.junglegaming.wagering.infrastructure.messaging;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.InboxMessageJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.OutboxMessageJpaRepository;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.containers.localstack.LocalStackContainer;
import org.testcontainers.junit.jupiter.Testcontainers;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.GetQueueUrlRequest;
import software.amazon.awssdk.services.sqs.model.Message;
import software.amazon.awssdk.services.sqs.model.QueueAttributeName;
import software.amazon.awssdk.services.sqs.model.ReceiveMessageRequest;
import software.amazon.awssdk.services.sqs.model.SendMessageRequest;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;

@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class WageringIntegrationIT {

    private static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:16-alpine")
            .withDatabaseName("wagering")
            .withUsername("wagering")
            .withPassword("wagering");

    private static final LocalStackContainer LOCALSTACK = new LocalStackContainer(
            org.testcontainers.utility.DockerImageName.parse("localstack/localstack:3.8")
    ).withServices(LocalStackContainer.Service.SQS);

    private static final ObjectMapper JSON = new ObjectMapper();

    private static SqsClient sqs;
    private static String transactionsQueueUrl;
    private static String eventsQueueUrl;

    @Autowired
    private TestRestTemplate restTemplate;

    @Autowired
    private InboxMessageJpaRepository inboxRepository;

    @Autowired
    private OutboxMessageJpaRepository outboxRepository;

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        POSTGRES.start();
        LOCALSTACK.start();
        initializeQueues();

        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("wagering.sqs.endpoint", () -> LOCALSTACK.getEndpointOverride(LocalStackContainer.Service.SQS).toString());
        registry.add("wagering.sqs.region", LOCALSTACK::getRegion);
        registry.add("wagering.sqs.poll-interval-ms", () -> "100");
        registry.add("wagering.sqs.initial-delay-ms", () -> "100");
        registry.add("wagering.outbox.poll-interval-ms", () -> "100");
        registry.add("wagering.outbox.initial-delay-ms", () -> "100");
        registry.add("wagering.pending-reference.poll-interval-ms", () -> "100");
        registry.add("wagering.pending-reference.initial-delay-ms", () -> "100");
    }

    private static void initializeQueues() {
        sqs = SqsClient.builder()
                .endpointOverride(LOCALSTACK.getEndpointOverride(LocalStackContainer.Service.SQS))
                .region(Region.of(LOCALSTACK.getRegion()))
                .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create(
                        LOCALSTACK.getAccessKey(), LOCALSTACK.getSecretKey()
                )))
                .build();

        String dlqUrl = sqs.createQueue(request -> request
                .queueName("wager-transactions-dlq.fifo")
                .attributes(Map.of(
                        QueueAttributeName.FIFO_QUEUE, "true",
                        QueueAttributeName.CONTENT_BASED_DEDUPLICATION, "false"
                )))
                .queueUrl();
        String dlqArn = sqs.getQueueAttributes(request -> request
                .queueUrl(dlqUrl)
                .attributeNames(QueueAttributeName.QUEUE_ARN))
                .attributes().get(QueueAttributeName.QUEUE_ARN);

        transactionsQueueUrl = sqs.createQueue(request -> request
                .queueName("wager-transactions.fifo")
                .attributes(Map.of(
                        QueueAttributeName.FIFO_QUEUE, "true",
                        QueueAttributeName.CONTENT_BASED_DEDUPLICATION, "false",
                        QueueAttributeName.REDRIVE_POLICY,
                        "{\"deadLetterTargetArn\":\"" + dlqArn + "\",\"maxReceiveCount\":\"5\"}"
                )))
                .queueUrl();
        eventsQueueUrl = sqs.createQueue(request -> request
                .queueName("wager-events.fifo")
                .attributes(Map.of(
                        QueueAttributeName.FIFO_QUEUE, "true",
                        QueueAttributeName.CONTENT_BASED_DEDUPLICATION, "false"
                )))
                .queueUrl();
    }

    @AfterAll
    static void closeSqs() {
        if (sqs != null) {
            sqs.close();
        }
    }

    @Test
    void identicalBetSentFiftyTimesIsAppliedOnce() throws Exception {
        String walletId = createWallet("1000.00");
        Map<String, Object> payload = betPayload(walletId, "100.00", "player-concurrent");
        String idempotencyKey = "concurrent:" + UUID.randomUUID();

        ExecutorService executor = Executors.newFixedThreadPool(10);
        CountDownLatch ready = new CountDownLatch(50);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<ResponseEntity<Map>>> futures = new ArrayList<>();
        for (int i = 0; i < 50; i++) {
            futures.add(executor.submit(() -> {
                ready.countDown();
                start.await();
                return submit(payload, idempotencyKey);
            }));
        }
        ready.await();
        start.countDown();

        List<Integer> statuses = new ArrayList<>();
        for (Future<ResponseEntity<Map>> future : futures) {
            statuses.add(future.get(30, TimeUnit.SECONDS).getStatusCode().value());
        }
        executor.shutdownNow();

        assertThat(statuses).allMatch(status -> status == HttpStatus.OK.value());
        assertThat(balance(walletId)).isEqualTo("900.00");
        assertThat(ledgerEntries(walletId)).hasSize(1);
    }

    @Test
    void competingBetsCannotOverdrawWallet() throws Exception {
        String walletId = createWallet("100.00");
        String playerId = "player-race-" + UUID.randomUUID();
        Map<String, Object> first = betPayload(walletId, "80.00", playerId);
        Map<String, Object> second = betPayload(walletId, "80.00", playerId);

        ExecutorService executor = Executors.newFixedThreadPool(2);
        CountDownLatch start = new CountDownLatch(1);
        Future<ResponseEntity<Map>> firstFuture = executor.submit(() -> {
            start.await();
            return submit(first, "race-1:" + UUID.randomUUID());
        });
        Future<ResponseEntity<Map>> secondFuture = executor.submit(() -> {
            start.await();
            return submit(second, "race-2:" + UUID.randomUUID());
        });
        start.countDown();

        List<Integer> statuses = List.of(
                firstFuture.get(30, TimeUnit.SECONDS).getStatusCode().value(),
                secondFuture.get(30, TimeUnit.SECONDS).getStatusCode().value()
        );
        executor.shutdownNow();

        assertThat(statuses).containsExactlyInAnyOrder(HttpStatus.OK.value(), HttpStatus.UNPROCESSABLE_ENTITY.value());
        assertThat(balance(walletId)).isEqualTo("20.00");
        assertThat(ledgerEntries(walletId)).hasSize(1);
    }

    @Test
    void sqsRedeliveryDoesNotDuplicateEffects() throws Exception {
        String walletId = createWallet("1000.00");
        String messageId = "msg-" + UUID.randomUUID();
        String idempotencyKey = "sqs:" + UUID.randomUUID();
        Map<String, Object> data = betPayload(walletId, "100.00", "player-sqs");

        sendTransactionMessage(messageId, idempotencyKey, data);
        await(() -> "900.00".equals(balance(walletId)));
        sendTransactionMessage(messageId, idempotencyKey, data);
        Thread.sleep(1000);

        assertThat(balance(walletId)).isEqualTo("900.00");
        assertThat(ledgerEntries(walletId)).hasSize(1);
        assertThat(inboxRepository.findByConsumerNameAndMessageId(
                "wager-transactions-consumer", messageId
        )).isPresent().get().extracting(entity -> entity.getProcessedAt()).isNotNull();
    }

    @Test
    void outboxEventsArePublishedAfterCommit() throws Exception {
        String walletId = createWallet("100.00");
        submit(betPayload(walletId, "10.00", "player-outbox"), "outbox:" + UUID.randomUUID());

        await(() -> outboxRepository.countByPublishedAtIsNull() == 0);
        List<Message> messages = sqs.receiveMessage(ReceiveMessageRequest.builder()
                .queueUrl(eventsQueueUrl)
                .maxNumberOfMessages(10)
                .waitTimeSeconds(1)
                .build()).messages();
        assertThat(messages).isNotEmpty();
        assertThat(messages).anyMatch(message -> message.body().contains("WagerTransactionProcessed"));
    }

    @Test
    void rollbackArrivingBeforeReferenceIsReprocessed() throws Exception {
        String walletId = createWallet("1000.00");
        String playerId = "player-rollback-" + UUID.randomUUID();
        String roundId = "round-" + UUID.randomUUID();
        Map<String, Object> bet = betPayload(walletId, "50.00", playerId);
        bet.put("roundId", roundId);

        Map<String, Object> rollback = new HashMap<>(bet);
        rollback.put("kind", "ROLLBACK");
        rollback.put("referenceExternalTransactionId", bet.get("externalTransactionId"));

        ResponseEntity<Map> rollbackResponse = submit(rollback, "rollback-first:" + UUID.randomUUID());
        assertThat(rollbackResponse.getStatusCode()).isEqualTo(HttpStatus.ACCEPTED);
        String rollbackTransactionId = rollbackResponse.getBody().get("transactionId").toString();

        submit(bet, "bet-after:" + UUID.randomUUID());

        await(() -> {
            ResponseEntity<Map> response = restTemplate.getForEntity(
                    "/wagering/transactions/" + rollbackTransactionId, Map.class
            );
            return "PROCESSED".equals(response.getBody().get("status"));
        });
        assertThat(balance(walletId)).isEqualTo("1000.00");
        assertThat(ledgerEntries(walletId)).hasSize(2);
    }

    private String createWallet(String amount) {
        Map<String, Object> body = Map.of(
                "playerId", "player-" + UUID.randomUUID(),
                "initialBalance", Map.of("amount", amount, "currency", "BRL")
        );
        ResponseEntity<Map> response = restTemplate.postForEntity("/wallets", json(body), Map.class);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.CREATED);
        return response.getBody().get("id").toString();
    }

    private Map<String, Object> betPayload(String walletId, String amount, String playerId) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("providerId", "provider-integration");
        payload.put("externalTransactionId", "tx-" + UUID.randomUUID());
        payload.put("playerId", playerId);
        payload.put("walletId", walletId);
        payload.put("roundId", "round-" + UUID.randomUUID());
        payload.put("gameId", "fortune-chimp");
        payload.put("kind", "BET");
        payload.put("money", Map.of("amount", amount, "currency", "BRL"));
        return payload;
    }

    private ResponseEntity<Map> submit(Map<String, Object> payload, String idempotencyKey) {
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        headers.set("Idempotency-Key", idempotencyKey);
        return restTemplate.exchange(
                "/wagering/transactions", HttpMethod.POST, new HttpEntity<>(payload, headers), Map.class
        );
    }

    private void sendTransactionMessage(String messageId, String idempotencyKey, Map<String, Object> data) throws Exception {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("messageId", messageId);
        envelope.put("type", "WagerTransactionRequested");
        envelope.put("occurredAt", Instant.now().toString());
        envelope.put("data", data);
        sqs.sendMessage(SendMessageRequest.builder()
                .queueUrl(transactionsQueueUrl)
                .messageBody(JSON.writeValueAsString(envelope))
                .messageGroupId(messageId)
                .messageDeduplicationId(UUID.randomUUID().toString())
                .build());
    }

    private String balance(String walletId) {
        ResponseEntity<Map> response = restTemplate.getForEntity("/wallets/" + walletId, Map.class);
        return ((Map<?, ?>) response.getBody().get("balance")).get("amount").toString();
    }

    private List<?> ledgerEntries(String walletId) {
        ResponseEntity<Map> response = restTemplate.getForEntity(
                "/wallets/" + walletId + "/ledger?limit=100", Map.class
        );
        return (List<?>) response.getBody().get("entries");
    }

    private HttpEntity<Map<String, Object>> json(Map<String, Object> body) {
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        return new HttpEntity<>(body, headers);
    }

    private void await(BooleanSupplier condition) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            if (condition.getAsBoolean()) {
                return;
            }
            try {
                Thread.sleep(100);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(ex);
            }
        }
        assertThat(condition.getAsBoolean()).isTrue();
    }
}
