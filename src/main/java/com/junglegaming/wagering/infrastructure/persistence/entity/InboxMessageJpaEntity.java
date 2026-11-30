package com.junglegaming.wagering.infrastructure.persistence.entity;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;

import java.time.Instant;

@Entity
@Table(name = "inbox_messages")
@IdClass(InboxMessageId.class)
public class InboxMessageJpaEntity {

    @Id
    @Column(name = "consumer_name", nullable = false, length = 64)
    private String consumerName;

    @Id
    @Column(name = "message_id", nullable = false, length = 128)
    private String messageId;

    @Column(name = "payload_hash", nullable = false, length = 64)
    private String payloadHash;

    @Column(name = "received_at", nullable = false)
    private Instant receivedAt;

    @Column(name = "processed_at")
    private Instant processedAt;

    public InboxMessageJpaEntity() {
    }

    public InboxMessageJpaEntity(String consumerName, String messageId, String payloadHash, Instant receivedAt, Instant processedAt) {
        this.consumerName = consumerName;
        this.messageId = messageId;
        this.payloadHash = payloadHash;
        this.receivedAt = receivedAt;
        this.processedAt = processedAt;
    }

    public String getConsumerName() { return consumerName; }
    public void setConsumerName(String consumerName) { this.consumerName = consumerName; }

    public String getMessageId() { return messageId; }
    public void setMessageId(String messageId) { this.messageId = messageId; }

    public String getPayloadHash() { return payloadHash; }
    public void setPayloadHash(String payloadHash) { this.payloadHash = payloadHash; }

    public Instant getReceivedAt() { return receivedAt; }
    public void setReceivedAt(Instant receivedAt) { this.receivedAt = receivedAt; }

    public Instant getProcessedAt() { return processedAt; }
    public void setProcessedAt(Instant processedAt) { this.processedAt = processedAt; }
}
