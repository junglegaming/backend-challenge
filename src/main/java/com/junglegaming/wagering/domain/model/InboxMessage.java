package com.junglegaming.wagering.domain.model;

import java.time.Instant;
import java.util.Objects;

/**
 * Persistent inbox record used for message deduplication by (consumerName, messageId).
 */
public final class InboxMessage {

    private final String consumerName;
    private final String messageId;
    private final String payloadHash;
    private final Instant receivedAt;
    private Instant processedAt;

    private InboxMessage(
            String consumerName,
            String messageId,
            String payloadHash,
            Instant receivedAt,
            Instant processedAt
    ) {
        this.consumerName = consumerName;
        this.messageId = messageId;
        this.payloadHash = payloadHash;
        this.receivedAt = receivedAt;
        this.processedAt = processedAt;
    }

    public static InboxMessage receive(
            String consumerName,
            String messageId,
            String payloadHash,
            Instant receivedAt
    ) {
        Objects.requireNonNull(consumerName, "consumerName must not be null");
        Objects.requireNonNull(messageId, "messageId must not be null");
        Objects.requireNonNull(payloadHash, "payloadHash must not be null");
        Instant now = receivedAt != null ? receivedAt : Instant.now();
        return new InboxMessage(consumerName, messageId, payloadHash, now, null);
    }

    public static InboxMessage rehydrate(
            String consumerName,
            String messageId,
            String payloadHash,
            Instant receivedAt,
            Instant processedAt
    ) {
        return new InboxMessage(consumerName, messageId, payloadHash, receivedAt, processedAt);
    }

    public boolean isProcessed() {
        return processedAt != null;
    }

    public void markProcessed(Instant at) {
        if (this.processedAt == null) {
            this.processedAt = at != null ? at : Instant.now();
        }
    }

    public String getConsumerName() { return consumerName; }
    public String getMessageId() { return messageId; }
    public String getPayloadHash() { return payloadHash; }
    public Instant getReceivedAt() { return receivedAt; }
    public Instant getProcessedAt() { return processedAt; }
}
