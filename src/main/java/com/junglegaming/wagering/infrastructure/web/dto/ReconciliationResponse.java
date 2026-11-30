package com.junglegaming.wagering.infrastructure.web.dto;

public record ReconciliationResponse(
        String walletId,
        MoneyDto storedBalance,
        MoneyDto calculatedBalance,
        MoneyDto difference,
        boolean consistent,
        int checkedEntries
) {}
