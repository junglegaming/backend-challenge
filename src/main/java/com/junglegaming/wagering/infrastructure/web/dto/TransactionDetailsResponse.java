package com.junglegaming.wagering.infrastructure.web.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.junglegaming.wagering.domain.model.FailureCode;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;

import java.time.Instant;

@JsonInclude(JsonInclude.Include.NON_NULL)
public record TransactionDetailsResponse(
        String transactionId,
        String providerId,
        String externalTransactionId,
        String idempotencyKey,
        String walletId,
        String playerId,
        String roundId,
        String gameId,
        WagerTransactionKind kind,
        MoneyDto money,
        WagerTransactionStatus status,
        String referenceExternalTransactionId,
        String referenceTransactionId,
        FailureCode failureCode,
        Instant createdAt,
        Instant processedAt
) {
    public static TransactionDetailsResponse from(WagerTransaction tx) {
        return new TransactionDetailsResponse(
                tx.getId(),
                tx.getProviderId(),
                tx.getExternalTransactionId(),
                tx.getIdempotencyKey(),
                tx.getWalletId(),
                tx.getPlayerId(),
                tx.getRoundId(),
                tx.getGameId(),
                tx.getKind(),
                new MoneyDto(tx.getMoney().getAmount(), tx.getMoney().getCurrency()),
                tx.getStatus(),
                tx.getReferenceExternalTransactionId(),
                tx.getReferenceTransactionId(),
                tx.getFailureCode(),
                tx.getCreatedAt(),
                tx.getProcessedAt()
        );
    }
}
