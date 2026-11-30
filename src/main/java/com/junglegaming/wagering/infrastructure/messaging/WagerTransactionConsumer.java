package com.junglegaming.wagering.infrastructure.messaging;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.application.usecase.ProcessInboundWagerMessageUseCase;
import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.IdempotencyConflictException;
import com.junglegaming.wagering.domain.exception.InvalidMoneyException;
import com.junglegaming.wagering.domain.exception.ResourceNotFoundException;
import com.junglegaming.wagering.domain.exception.TransactionRejectedException;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.DeleteMessageRequest;
import software.amazon.awssdk.services.sqs.model.GetQueueUrlRequest;
import software.amazon.awssdk.services.sqs.model.Message;
import software.amazon.awssdk.services.sqs.model.QueueAttributeName;
import software.amazon.awssdk.services.sqs.model.ReceiveMessageRequest;
import software.amazon.awssdk.services.sqs.model.ReceiveMessageResponse;
import software.amazon.awssdk.services.sqs.model.SendMessageRequest;
import software.amazon.awssdk.services.sqs.model.SqsException;

import jakarta.annotation.PreDestroy;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

@Component
@ConditionalOnProperty(prefix = "wagering.sqs.consumer", name = "enabled", havingValue = "true", matchIfMissing = true)
public class WagerTransactionConsumer {

    private static final Logger log = LoggerFactory.getLogger(WagerTransactionConsumer.class);
    private static final String EXPECTED_TYPE = "WagerTransactionRequested";

    private final SqsClient sqsClient;
    private final ObjectMapper objectMapper;
    private final ProcessInboundWagerMessageUseCase inboundUseCase;
    private final WageringMetrics metrics;
    private final String transactionsQueueName;
    private final String dlqQueueName;
    private final int maxBatchSize;
    private final int longPollSeconds;
    private final int visibilityTimeoutSeconds;
    private final int maxReceiveCount;
    private final AtomicReference<String> transactionsQueueUrl = new AtomicReference<>();
    private final AtomicReference<String> dlqQueueUrl = new AtomicReference<>();
    private final AtomicBoolean running = new AtomicBoolean(true);
    private final AtomicBoolean polling = new AtomicBoolean(false);

    public WagerTransactionConsumer(
            SqsClient sqsClient,
            ObjectMapper objectMapper,
            ProcessInboundWagerMessageUseCase inboundUseCase,
            WageringMetrics metrics,
            @Value("${wagering.sqs.transactions-queue}") String transactionsQueueName,
            @Value("${wagering.sqs.transactions-dlq}") String dlqQueueName,
            @Value("${wagering.sqs.max-batch-size:10}") int maxBatchSize,
            @Value("${wagering.sqs.long-poll-seconds:5}") int longPollSeconds,
            @Value("${wagering.sqs.visibility-timeout-seconds:30}") int visibilityTimeoutSeconds,
            @Value("${wagering.sqs.max-receive-count:5}") int maxReceiveCount
    ) {
        this.sqsClient = sqsClient;
        this.objectMapper = objectMapper;
        this.inboundUseCase = inboundUseCase;
        this.metrics = metrics;
        this.transactionsQueueName = transactionsQueueName;
        this.dlqQueueName = dlqQueueName;
        this.maxBatchSize = maxBatchSize;
        this.longPollSeconds = longPollSeconds;
        this.visibilityTimeoutSeconds = visibilityTimeoutSeconds;
        this.maxReceiveCount = maxReceiveCount;
    }

    @PreDestroy
    public void stop() {
        running.set(false);
    }

    @Scheduled(
            fixedDelayString = "${wagering.sqs.poll-interval-ms:1000}",
            initialDelayString = "${wagering.sqs.initial-delay-ms:2000}"
    )
    public void poll() {
        if (!running.get() || !polling.compareAndSet(false, true)) {
            return;
        }
        try {
            ReceiveMessageResponse response = sqsClient.receiveMessage(ReceiveMessageRequest.builder()
                    .queueUrl(resolveQueueUrl(transactionsQueueName, transactionsQueueUrl))
                    .maxNumberOfMessages(maxBatchSize)
                    .waitTimeSeconds(longPollSeconds)
                    .visibilityTimeout(visibilityTimeoutSeconds)
                    .attributeNames(QueueAttributeName.ALL)
                    .build());
            for (Message message : response.messages()) {
                handle(message);
            }
        } catch (SqsException ex) {
            metrics.recordSqsRetry();
            log.warn("SQS receive failed; messages will be retried", ex);
        } finally {
            polling.set(false);
        }
    }

    private void handle(Message message) {
        String messageId = message.messageId();
        MDC.put("messageId", messageId);
        MDC.put("correlationId", messageId);
        try {
            ProcessInboundWagerMessageUseCase.Command command = parse(message.body(), messageId);
            MDC.put("walletId", command.walletId());
            MDC.put("providerId", command.providerId());
            try {
                ProcessInboundWagerMessageUseCase.Result result = inboundUseCase.execute(command);
                if (result.duplicate()) {
                    log.info("Duplicate SQS message ignored");
                } else {
                    MDC.put("transactionId", result.transactionId());
                    log.info("SQS wager message committed with status {}", result.status());
                }
                acknowledge(message);
            } catch (IdempotencyConflictException ex) {
                log.warn("SQS message conflicts with persisted payload: {}", ex.getMessage());
                acknowledge(message);
            } catch (DataIntegrityViolationException ex) {
                log.warn("Duplicate SQS message detected by inbox primary key");
                metrics.recordDuplicateDetected("sqs-inbox");
                metrics.recordSqsDuplicate();
                acknowledge(message);
            } catch (InvalidMoneyException | CurrencyMismatchException | TransactionRejectedException
                     | ResourceNotFoundException | IllegalArgumentException ex) {
                log.warn("SQS message rejected by business rules: {}", ex.getMessage());
                acknowledge(message);
            } catch (PessimisticLockingFailureException ex) {
                metrics.recordLockConflict();
                metrics.recordSqsRetry();
                log.warn("Lock conflict while processing SQS message; visibility timeout will retry", ex);
            } catch (DataAccessException ex) {
                metrics.recordSqsRetry();
                log.warn("Transient persistence failure while processing SQS message; will retry", ex);
            } catch (RuntimeException ex) {
                if (receiveCount(message) >= maxReceiveCount) {
                    sendToDlq(message, "UNHANDLED");
                    metrics.recordSqsDlq("UNHANDLED");
                    acknowledge(message);
                } else {
                    metrics.recordSqsRetry();
                    log.warn("Unexpected failure while processing SQS message; will retry", ex);
                }
            }
        } catch (MessageParseException ex) {
            metrics.recordSqsDlq("INVALID_ENVELOPE");
            log.warn("Invalid SQS envelope moved to DLQ: {}", ex.getMessage());
            sendToDlq(message, "INVALID_ENVELOPE");
            acknowledge(message);
        } finally {
            MDC.remove("messageId");
            MDC.remove("correlationId");
            MDC.remove("transactionId");
            MDC.remove("walletId");
            MDC.remove("providerId");
        }
    }

    private ProcessInboundWagerMessageUseCase.Command parse(String body, String fallbackMessageId) throws MessageParseException {
        JsonNode root;
        try {
            root = objectMapper.readTree(body);
        } catch (JsonProcessingException ex) {
            throw new MessageParseException("body is not valid JSON");
        }
        if (root == null || !root.isObject()) {
            throw new MessageParseException("body must be a JSON object");
        }
        String type = text(root, "type");
        if (!EXPECTED_TYPE.equals(type)) {
            throw new MessageParseException("unexpected message type: " + type);
        }
        String messageId = text(root, "messageId");
        if (messageId == null || messageId.isBlank()) {
            messageId = fallbackMessageId;
        }
        JsonNode data = root.get("data");
        if (data == null || !data.isObject()) {
            throw new MessageParseException("data must be a JSON object");
        }

        String providerId = text(data, "providerId");
        String externalTransactionId = text(data, "externalTransactionId");
        JsonNode idempotencyNode = data.get("idempotencyKey");
        String idempotencyKey = idempotencyNode != null && idempotencyNode.isTextual()
                ? idempotencyNode.asText()
                : null;
        if (idempotencyKey == null || idempotencyKey.isBlank()) {
            idempotencyKey = providerId + ":" + externalTransactionId;
        }
        JsonNode money = data.get("money");
        if (money == null || !money.isObject()) {
            throw new MessageParseException("money must be a JSON object");
        }
        WagerTransactionKind kind;
        try {
            kind = WagerTransactionKind.valueOf(text(data, "kind"));
        } catch (IllegalArgumentException ex) {
            throw new MessageParseException("unknown transaction kind");
        }
        Map<String, Object> payload = objectMapper.convertValue(data, new TypeReference<>() {});
        JsonNode reference = data.get("referenceExternalTransactionId");
        String referenceExternalTransactionId = reference != null && reference.isTextual()
                ? reference.asText()
                : null;

        return new ProcessInboundWagerMessageUseCase.Command(
                messageId,
                idempotencyKey,
                providerId,
                externalTransactionId,
                text(data, "playerId"),
                text(data, "walletId"),
                text(data, "roundId"),
                text(data, "gameId"),
                kind,
                text(money, "amount"),
                text(money, "currency"),
                referenceExternalTransactionId,
                messageId,
                messageId,
                payload
        );
    }

    private String text(JsonNode node, String field) throws MessageParseException {
        JsonNode value = node.get(field);
        if (value == null || !value.isTextual() || value.asText().isBlank()) {
            throw new MessageParseException("field '" + field + "' must be a non-blank string");
        }
        return value.asText();
    }

    private void acknowledge(Message message) {
        try {
            sqsClient.deleteMessage(DeleteMessageRequest.builder()
                    .queueUrl(resolveQueueUrl(transactionsQueueName, transactionsQueueUrl))
                    .receiptHandle(message.receiptHandle())
                    .build());
        } catch (SqsException ex) {
            log.warn("Failed to acknowledge SQS message; inbox will deduplicate redelivery", ex);
        }
    }

    private void sendToDlq(Message message, String reason) {
        try {
            sqsClient.sendMessage(SendMessageRequest.builder()
                    .queueUrl(resolveQueueUrl(dlqQueueName, dlqQueueUrl))
                    .messageBody(message.body())
                    .messageGroupId(message.messageId())
                    .messageDeduplicationId(message.messageId())
                    .build());
            log.warn("SQS message moved to DLQ: {}", reason);
        } catch (SqsException ex) {
            log.error("Failed to move SQS message to DLQ", ex);
        }
    }

    private int receiveCount(Message message) {
        String raw = message.attributes() != null
                ? message.attributes().get("ApproximateReceiveCount")
                : null;
        if (raw == null) {
            return 1;
        }
        try {
            return Integer.parseInt(raw);
        } catch (NumberFormatException ex) {
            return 1;
        }
    }

    private String resolveQueueUrl(String queueName, AtomicReference<String> cache) {
        String url = cache.get();
        if (url != null) {
            return url;
        }
        synchronized (cache) {
            url = cache.get();
            if (url == null) {
                url = sqsClient.getQueueUrl(GetQueueUrlRequest.builder().queueName(queueName).build()).queueUrl();
                cache.set(url);
            }
            return url;
        }
    }

    private static final class MessageParseException extends RuntimeException {
        private MessageParseException(String message) {
            super(message);
        }
    }
}
