package com.junglegaming.wagering.domain.event;

import com.junglegaming.wagering.domain.model.LedgerDirection;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;

import java.time.Instant;

public final class WalletBalanceChangedEvent extends IntegrationEvent<WalletBalanceChangedEvent.Data> {

    public static final String EVENT_TYPE = "WalletBalanceChanged";
    public static final int VERSION = 1;

    public record Data(
            String walletId,
            String transactionId,
            LedgerDirection direction,
            MoneySnapshot money,
            MoneySnapshot balanceBefore,
            MoneySnapshot balanceAfter,
            long walletVersion
    ) {}

    private WalletBalanceChangedEvent(
            String eventId,
            String aggregateId,
            String correlationId,
            String causationId,
            Instant occurredAt,
            Data data
    ) {
        super(eventId, aggregateId, correlationId, causationId, occurredAt, data);
    }

    public static WalletBalanceChangedEvent from(
            String eventId,
            Wallet wallet,
            WalletLedgerEntry entry,
            String correlationId,
            String causationId
    ) {
        Data data = new Data(
                wallet.getId(),
                entry.getTransactionId(),
                entry.getDirection(),
                MoneySnapshot.from(entry.getMoney()),
                MoneySnapshot.from(entry.getBalanceBefore()),
                MoneySnapshot.from(entry.getBalanceAfter()),
                wallet.getVersion()
        );
        return new WalletBalanceChangedEvent(
                eventId,
                wallet.getId(),
                correlationId,
                causationId,
                entry.getCreatedAt(),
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
