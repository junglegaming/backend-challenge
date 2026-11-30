package com.junglegaming.wagering.infrastructure.messaging;

import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.domain.model.OutboxMessage;
import com.junglegaming.wagering.infrastructure.persistence.entity.OutboxMessageJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.OutboxMessageJpaRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import software.amazon.awssdk.core.exception.SdkException;
import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.GetQueueUrlRequest;
import software.amazon.awssdk.services.sqs.model.SendMessageRequest;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

@Component
@ConditionalOnProperty(prefix = "wagering.outbox.publisher", name = "enabled", havingValue = "true", matchIfMissing = true)
public class OutboxPublisher {

    private static final Logger log = LoggerFactory.getLogger(OutboxPublisher.class);

    private final SqsClient sqsClient;
    private final OutboxMessageJpaRepository outboxRepository;
    private final WageringMetrics metrics;
    private final String eventsQueueName;
    private final int batchSize;
    private final AtomicReference<String> queueUrl = new AtomicReference<>();

    public OutboxPublisher(
            SqsClient sqsClient,
            OutboxMessageJpaRepository outboxRepository,
            WageringMetrics metrics,
            @Value("${wagering.sqs.events-queue}") String eventsQueueName,
            @Value("${wagering.outbox.batch-size:50}") int batchSize
    ) {
        this.sqsClient = sqsClient;
        this.outboxRepository = outboxRepository;
        this.metrics = metrics;
        this.eventsQueueName = eventsQueueName;
        this.batchSize = batchSize;
    }

    @Scheduled(
            fixedDelayString = "${wagering.outbox.poll-interval-ms:500}",
            initialDelayString = "${wagering.outbox.initial-delay-ms:1000}"
    )
    @Transactional
    public int publishDue() {
        String url;
        try {
            url = resolveQueueUrl();
        } catch (SdkException ex) {
            log.warn("SQS outbox queue is unavailable; publication will be retried", ex);
            return 0;
        }

        Instant now = Instant.now();
        List<OutboxMessageJpaEntity> entities = outboxRepository.findDueForPublishingForUpdate(now, batchSize);
        for (OutboxMessageJpaEntity entity : entities) {
            OutboxMessage message = DomainPersistenceMapper.toDomain(entity);
            if (!message.isDue(now)) {
                continue;
            }
            MDC.put("eventId", message.getId());
            MDC.put("transactionId", message.getAggregateId());
            try {
                sqsClient.sendMessage(SendMessageRequest.builder()
                        .queueUrl(url)
                        .messageBody(message.getPayloadJson())
                        .messageGroupId(message.getAggregateId())
                        .messageDeduplicationId(message.getId())
                        .build());
                Instant publishedAt = Instant.now();
                message.markPublished(publishedAt);
                outboxRepository.save(DomainPersistenceMapper.toEntity(message));
                metrics.recordOutboxPublished(message.getEventType());
                metrics.recordOutboxLagSeconds(Duration.between(message.getOccurredAt(), publishedAt).getSeconds());
                log.info("Outbox event published");
            } catch (SdkException ex) {
                message.scheduleRetry(now);
                outboxRepository.save(DomainPersistenceMapper.toEntity(message));
                metrics.recordOutboxRetry(message.getEventType());
                log.warn("Outbox publication failed; retry scheduled", ex);
            } finally {
                MDC.remove("eventId");
                MDC.remove("transactionId");
            }
        }
        metrics.setOutboxPending((int) outboxRepository.countByPublishedAtIsNull());
        return entities.size();
    }

    private String resolveQueueUrl() {
        String url = queueUrl.get();
        if (url != null) {
            return url;
        }
        synchronized (queueUrl) {
            url = queueUrl.get();
            if (url == null) {
                url = sqsClient.getQueueUrl(GetQueueUrlRequest.builder().queueName(eventsQueueName).build()).queueUrl();
                queueUrl.set(url);
            }
            return url;
        }
    }
}
