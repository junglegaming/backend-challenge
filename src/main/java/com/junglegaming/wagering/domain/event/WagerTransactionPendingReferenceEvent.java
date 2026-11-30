package com.junglegaming.wagering.domain.event;

import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;

import java.time.Instant;

public final class WagerTransactionPendingReferenceEvent extends IntegrationEvent<WagerTransactionPendingReferenceEvent.Data> {

    public static final String EVENT_TYPE = "WagerTransactionPendingReference";
    public static final int VERSION = 1;

    public record Data(
            String transactionId,
            String providerId,
            String externalTransactionId,
            String walletId,
            String referenceExternalTransactionId,
            WagerTransactionKind kind,
            MoneySnapshot money
    ) {}

    private WagerTransactionPendingReferenceEvent(
            String eventId,
            String aggregateId,
            String correlationId,
            String causationId,
            Instant occurredAt,
            Data data
    ) {
        super(eventId, aggregateId, correlationId, causationId, occurredAt, data);
    }

    public static WagerTransactionPendingReferenceEvent from(
            String eventId,
            WagerTransaction tx,
            String correlationId,
            String causationId,
            Instant occurredAt
    ) {
        Data data = new Data(
                tx.getId(),
                tx.getProviderId(),
                tx.getExternalTransactionId(),
                tx.getWalletId(),
                tx.getReferenceExternalTransactionId(),
                tx.getKind(),
                MoneySnapshot.from(tx.getMoney())
        );
        return new WagerTransactionPendingReferenceEvent(
                eventId,
                tx.getId(),
                correlationId,
                causationId,
                occurredAt,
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
