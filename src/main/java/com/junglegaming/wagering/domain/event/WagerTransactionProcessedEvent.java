package com.junglegaming.wagering.domain.event;

import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;

import java.time.Instant;

public final class WagerTransactionProcessedEvent extends IntegrationEvent<WagerTransactionProcessedEvent.Data> {

    public static final String EVENT_TYPE = "WagerTransactionProcessed";
    public static final int VERSION = 1;

    public record Data(
            String transactionId,
            String providerId,
            String externalTransactionId,
            String walletId,
            String playerId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            MoneySnapshot money,
            String referenceTransactionId,
            Instant processedAt
    ) {}

    private WagerTransactionProcessedEvent(
            String eventId,
            String aggregateId,
            String correlationId,
            String causationId,
            Instant occurredAt,
            Data data
    ) {
        super(eventId, aggregateId, correlationId, causationId, occurredAt, data);
    }

    public static WagerTransactionProcessedEvent from(
            String eventId,
            WagerTransaction tx,
            String correlationId,
            String causationId
    ) {
        Instant occurred = tx.getProcessedAt() != null ? tx.getProcessedAt() : Instant.now();
        Data data = new Data(
                tx.getId(),
                tx.getProviderId(),
                tx.getExternalTransactionId(),
                tx.getWalletId(),
                tx.getPlayerId(),
                tx.getRoundId(),
                tx.getGameId(),
                tx.getKind(),
                MoneySnapshot.from(tx.getMoney()),
                tx.getReferenceTransactionId(),
                occurred
        );
        return new WagerTransactionProcessedEvent(
                eventId,
                tx.getId(),
                correlationId,
                causationId,
                occurred,
                data
        );
    }

    @Override
    public String getEventType() {
        return EVENT_TYPE;
    }

    @Override
    public int getVersion() {
        return VERSION;
    }
}
