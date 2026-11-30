package com.junglegaming.wagering.domain.model;

import java.time.Instant;
import java.util.Objects;

/**
 * Transactional outbox message representing an integration event awaiting publication.
 */
public final class OutboxMessage {

    private static final long BASE_BACKOFF_SECONDS = 2L;
    private static final long MAX_BACKOFF_SECONDS = 300L; // 5 minutes cap

    private final String id;
    private final String aggregateId;
    private final String eventType;
    private final String payloadJson;
    private final Instant occurredAt;
    private int attempts;
    private Instant nextAttemptAt;
    private Instant publishedAt;

    private OutboxMessage(
            String id,
            String aggregateId,
            String eventType,
            String payloadJson,
            Instant occurredAt,
            int attempts,
            Instant nextAttemptAt,
            Instant publishedAt
    ) {
        this.id = id;
        this.aggregateId = aggregateId;
        this.eventType = eventType;
        this.payloadJson = payloadJson;
        this.occurredAt = occurredAt;
        this.attempts = attempts;
        this.nextAttemptAt = nextAttemptAt;
        this.publishedAt = publishedAt;
    }

    public static OutboxMessage enqueue(
            String id,
            String aggregateId,
            String eventType,
            String payloadJson,
            Instant occurredAt
    ) {
        Objects.requireNonNull(id, "id must not be null");
        Objects.requireNonNull(aggregateId, "aggregateId must not be null");
        Objects.requireNonNull(eventType, "eventType must not be null");
        Objects.requireNonNull(payloadJson, "payloadJson must not be null");
        Instant now = occurredAt != null ? occurredAt : Instant.now();
        return new OutboxMessage(id, aggregateId, eventType, payloadJson, now, 0, now, null);
    }

    public static OutboxMessage rehydrate(
            String id,
            String aggregateId,
            String eventType,
            String payloadJson,
            Instant occurredAt,
            int attempts,
            Instant nextAttemptAt,
            Instant publishedAt
    ) {
        return new OutboxMessage(id, aggregateId, eventType, payloadJson, occurredAt, attempts, nextAttemptAt, publishedAt);
    }

    public boolean isPending() {
        return publishedAt == null;
    }

    public boolean isDue(Instant now) {
        return isPending() && (nextAttemptAt == null || !nextAttemptAt.isAfter(now));
    }

    public void markPublished(Instant at) {
        this.publishedAt = at != null ? at : Instant.now();
    }

    public void scheduleRetry(Instant now) {
        this.attempts++;
        long delaySeconds = Math.min(MAX_BACKOFF_SECONDS, BASE_BACKOFF_SECONDS * (1L << Math.min(this.attempts - 1, 10)));
        Instant base = now != null ? now : Instant.now();
        this.nextAttemptAt = base.plusSeconds(delaySeconds);
    }

    public String getId() { return id; }
    public String getAggregateId() { return aggregateId; }
    public String getEventType() { return eventType; }
    public String getPayloadJson() { return payloadJson; }
    public Instant getOccurredAt() { return occurredAt; }
    public int getAttempts() { return attempts; }
    public Instant getNextAttemptAt() { return nextAttemptAt; }
    public Instant getPublishedAt() { return publishedAt; }
}
