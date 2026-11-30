package com.junglegaming.wagering.infrastructure.web.dto;

import com.junglegaming.wagering.domain.model.LedgerDirection;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;

import java.time.Instant;

public record LedgerEntryResponse(
        String id,
        String walletId,
        String transactionId,
        LedgerDirection direction,
        MoneyDto money,
        MoneyDto balanceBefore,
        MoneyDto balanceAfter,
        Instant createdAt
) {
    public static LedgerEntryResponse from(WalletLedgerEntry entry) {
        return new LedgerEntryResponse(
                entry.getId(),
                entry.getWalletId(),
                entry.getTransactionId(),
                entry.getDirection(),
                new MoneyDto(entry.getMoney().getAmount(), entry.getMoney().getCurrency()),
                new MoneyDto(entry.getBalanceBefore().getAmount(), entry.getBalanceBefore().getCurrency()),
                new MoneyDto(entry.getBalanceAfter().getAmount(), entry.getBalanceAfter().getCurrency()),
                entry.getCreatedAt()
        );
    }
}
