package com.junglegaming.wagering.application.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import com.junglegaming.wagering.domain.event.IntegrationEvent;
import com.junglegaming.wagering.domain.model.OutboxMessage;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.OutboxMessageJpaRepository;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

@Component
public class OutboxEventEnqueuer {

    private final OutboxMessageJpaRepository outboxRepository;
    private final ObjectMapper objectMapper;

    public OutboxEventEnqueuer(OutboxMessageJpaRepository outboxRepository) {
        this.outboxRepository = outboxRepository;
        this.objectMapper = new ObjectMapper()
                .registerModule(new JavaTimeModule())
                .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
    }

    public void enqueue(IntegrationEvent<?> event) {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("eventId", event.getEventId());
        envelope.put("eventType", event.getEventType());
        envelope.put("aggregateId", event.getAggregateId());
        envelope.put("correlationId", event.getCorrelationId());
        if (event.getCausationId() != null) {
            envelope.put("causationId", event.getCausationId());
        }
        envelope.put("occurredAt", event.getOccurredAt().toString());
        envelope.put("version", event.getVersion());
        envelope.put("data", event.getData());

        try {
            String payloadJson = objectMapper.writeValueAsString(envelope);
            OutboxMessage message = OutboxMessage.enqueue(
                    event.getEventId(),
                    event.getAggregateId(),
                    event.getEventType(),
                    payloadJson,
                    event.getOccurredAt()
            );
            outboxRepository.save(DomainPersistenceMapper.toEntity(message));
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Failed to serialize integration event: " + event.getEventType(), e);
        }
    }
}
