package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.application.service.PayloadHasher;
import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.domain.exception.IdempotencyConflictException;
import com.junglegaming.wagering.domain.model.InboxMessage;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import com.junglegaming.wagering.infrastructure.persistence.entity.InboxMessageJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.InboxMessageJpaRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;

@Service
public class ProcessInboundWagerMessageUseCase {

    public static final String CONSUMER_NAME = "wager-transactions-consumer";

    private final InboxMessageJpaRepository inboxRepository;
    private final ProcessWagerTransactionUseCase processWagerTransactionUseCase;
    private final PayloadHasher payloadHasher;
    private final WageringMetrics metrics;

    public ProcessInboundWagerMessageUseCase(
            InboxMessageJpaRepository inboxRepository,
            ProcessWagerTransactionUseCase processWagerTransactionUseCase,
            PayloadHasher payloadHasher,
            WageringMetrics metrics
    ) {
        this.inboxRepository = inboxRepository;
        this.processWagerTransactionUseCase = processWagerTransactionUseCase;
        this.payloadHasher = payloadHasher;
        this.metrics = metrics;
    }

    public record Command(
            String messageId,
            String idempotencyKey,
            String providerId,
            String externalTransactionId,
            String playerId,
            String walletId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            String amount,
            String currency,
            String referenceExternalTransactionId,
            String correlationId,
            String causationId,
            Map<String, Object> payload
    ) {}

    public record Result(String transactionId, WagerTransactionStatus status, boolean duplicate) {}

    @Transactional
    public Result execute(Command cmd) {
        String payloadHash = payloadHasher.hash(Map.of("data", canonicalize(cmd.payload())));

        Optional<InboxMessageJpaEntity> existing =
                inboxRepository.findByConsumerNameAndMessageId(CONSUMER_NAME, cmd.messageId());
        if (existing.isPresent()) {
            InboxMessage previous = DomainPersistenceMapper.toDomain(existing.get());
            if (!previous.getPayloadHash().equals(payloadHash)) {
                metrics.recordIdempotencyConflict();
                throw new IdempotencyConflictException(
                        "Message '" + cmd.messageId() + "' was already received with a different payload"
                );
            }
            metrics.recordDuplicateDetected("sqs-inbox");
            metrics.recordSqsDuplicate();
            return new Result(null, null, true);
        }

        Instant receivedAt = Instant.now();
        InboxMessage inbox = InboxMessage.receive(CONSUMER_NAME, cmd.messageId(), payloadHash, receivedAt);
        inboxRepository.saveAndFlush(DomainPersistenceMapper.toEntity(inbox));

        ProcessWagerTransactionUseCase.Result result = processWagerTransactionUseCase.execute(
                new ProcessWagerTransactionUseCase.Command(
                        cmd.providerId(),
                        cmd.externalTransactionId(),
                        cmd.idempotencyKey(),
                        cmd.playerId(),
                        cmd.walletId(),
                        cmd.roundId(),
                        cmd.gameId(),
                        cmd.kind(),
                        cmd.amount(),
                        cmd.currency(),
                        cmd.referenceExternalTransactionId(),
                        cmd.correlationId(),
                        cmd.causationId(),
                        "sqs"
                )
        );

        inbox.markProcessed(Instant.now());
        inboxRepository.save(DomainPersistenceMapper.toEntity(inbox));

        return new Result(result.transactionId(), result.status(), false);
    }

    private Object canonicalize(Object value) {
        if (value instanceof Map<?, ?> map) {
            TreeMap<String, Object> sorted = new TreeMap<>();
            map.forEach((key, entryValue) -> sorted.put(String.valueOf(key), canonicalize(entryValue)));
            return sorted;
        }
        if (value instanceof List<?> list) {
            return list.stream().map(this::canonicalize).toList();
        }
        return value;
    }
}
