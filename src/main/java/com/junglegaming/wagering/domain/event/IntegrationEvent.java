package com.junglegaming.wagering.domain.event;

import java.time.Instant;
import java.util.Objects;

/**
 * Base envelope for all domain/integration events stored in the transactional outbox.
 */
public abstract class IntegrationEvent<T> {

    private final String eventId;
    private final String aggregateId;
    private final String correlationId;
    private final String causationId;
    private final Instant occurredAt;
    private final T data;

    protected IntegrationEvent(
            String eventId,
            String aggregateId,
            String correlationId,
            String causationId,
            Instant occurredAt,
            T data
    ) {
        this.eventId = Objects.requireNonNull(eventId, "eventId must not be null");
        this.aggregateId = Objects.requireNonNull(aggregateId, "aggregateId must not be null");
        this.correlationId = Objects.requireNonNull(correlationId, "correlationId must not be null");
        this.causationId = causationId;
        this.occurredAt = Objects.requireNonNull(occurredAt, "occurredAt must not be null");
        this.data = Objects.requireNonNull(data, "data must not be null");
    }

    public abstract String getEventType();

    public abstract int getVersion();

    public String getEventId() {
        return eventId;
    }

    public String getAggregateId() {
        return aggregateId;
    }

    public String getCorrelationId() {
        return correlationId;
    }

    public String getCausationId() {
        return causationId;
    }

    public Instant getOccurredAt() {
        return occurredAt;
    }

    public T getData() {
        return data;
    }
}
