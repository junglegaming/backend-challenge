package com.junglegaming.wagering.infrastructure.persistence.mapper;

import com.junglegaming.wagering.domain.model.InboxMessage;
import com.junglegaming.wagering.domain.model.Money;
import com.junglegaming.wagering.domain.model.OutboxMessage;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;
import com.junglegaming.wagering.infrastructure.persistence.entity.InboxMessageJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.OutboxMessageJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WagerTransactionJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WalletJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WalletLedgerEntryJpaEntity;

import java.math.BigDecimal;

public final class DomainPersistenceMapper {

    private DomainPersistenceMapper() {
    }

    public static Wallet toDomain(WalletJpaEntity entity) {
        return Wallet.rehydrate(
                entity.getId(),
                entity.getPlayerId(),
                entity.getCurrency(),
                Money.rehydrate(entity.getBalance().toPlainString(), entity.getCurrency()),
                entity.getVersion(),
                entity.getCreatedAt(),
                entity.getUpdatedAt()
        );
    }

    public static WalletJpaEntity toEntity(Wallet domain) {
        return new WalletJpaEntity(
                domain.getId(),
                domain.getPlayerId(),
                domain.getCurrency(),
                new BigDecimal(domain.getBalance().getAmount()),
                domain.getVersion(),
                domain.getCreatedAt(),
                domain.getUpdatedAt()
        );
    }

    public static WalletLedgerEntry toDomain(WalletLedgerEntryJpaEntity entity) {
        String currency = entity.getCurrency();
        return WalletLedgerEntry.rehydrate(
                entity.getId(),
                entity.getWalletId(),
                entity.getTransactionId(),
                entity.getDirection(),
                Money.rehydrate(entity.getAmount().toPlainString(), currency),
                Money.rehydrate(entity.getBalanceBefore().toPlainString(), currency),
                Money.rehydrate(entity.getBalanceAfter().toPlainString(), currency),
                entity.getCreatedAt()
        );
    }

    public static WalletLedgerEntryJpaEntity toEntity(WalletLedgerEntry domain) {
        return new WalletLedgerEntryJpaEntity(
                domain.getId(),
                domain.getWalletId(),
                domain.getTransactionId(),
                domain.getDirection(),
                new BigDecimal(domain.getMoney().getAmount()),
                domain.getMoney().getCurrency(),
                new BigDecimal(domain.getBalanceBefore().getAmount()),
                new BigDecimal(domain.getBalanceAfter().getAmount()),
                domain.getCreatedAt()
        );
    }

    public static WagerTransaction toDomain(WagerTransactionJpaEntity entity) {
        return WagerTransaction.rehydrate(
                entity.getId(),
                entity.getProviderId(),
                entity.getExternalTransactionId(),
                entity.getIdempotencyKey(),
                entity.getPayloadHash(),
                entity.getWalletId(),
                entity.getPlayerId(),
                entity.getRoundId(),
                entity.getGameId(),
                entity.getKind(),
                Money.rehydrate(entity.getAmount().toPlainString(), entity.getCurrency()),
                entity.getReferenceExternalTransactionId(),
                entity.getCreatedAt(),
                entity.getStatus(),
                entity.getReferenceTransactionId(),
                entity.getFailureCode(),
                entity.getProcessedAt()
        );
    }

    public static WagerTransactionJpaEntity toEntity(WagerTransaction domain, BigDecimal balanceAfter, int retryCount, java.time.Instant nextRetryAt) {
        WagerTransactionJpaEntity entity = new WagerTransactionJpaEntity();
        entity.setId(domain.getId());
        entity.setProviderId(domain.getProviderId());
        entity.setExternalTransactionId(domain.getExternalTransactionId());
        entity.setIdempotencyKey(domain.getIdempotencyKey());
        entity.setPayloadHash(domain.getPayloadHash());
        entity.setWalletId(domain.getWalletId());
        entity.setPlayerId(domain.getPlayerId());
        entity.setRoundId(domain.getRoundId());
        entity.setGameId(domain.getGameId());
        entity.setKind(domain.getKind());
        entity.setAmount(new BigDecimal(domain.getMoney().getAmount()));
        entity.setCurrency(domain.getMoney().getCurrency());
        entity.setReferenceExternalTransactionId(domain.getReferenceExternalTransactionId());
        entity.setReferenceTransactionId(domain.getReferenceTransactionId());
        entity.setStatus(domain.getStatus());
        entity.setFailureCode(domain.getFailureCode());
        entity.setBalanceAfter(balanceAfter);
        entity.setRetryCount(retryCount);
        entity.setNextRetryAt(nextRetryAt);
        entity.setCreatedAt(domain.getCreatedAt());
        entity.setProcessedAt(domain.getProcessedAt());
        return entity;
    }

    public static InboxMessage toDomain(InboxMessageJpaEntity entity) {
        return InboxMessage.rehydrate(
                entity.getConsumerName(),
                entity.getMessageId(),
                entity.getPayloadHash(),
                entity.getReceivedAt(),
                entity.getProcessedAt()
        );
    }

    public static InboxMessageJpaEntity toEntity(InboxMessage domain) {
        return new InboxMessageJpaEntity(
                domain.getConsumerName(),
                domain.getMessageId(),
                domain.getPayloadHash(),
                domain.getReceivedAt(),
                domain.getProcessedAt()
        );
    }

    public static OutboxMessage toDomain(OutboxMessageJpaEntity entity) {
        return OutboxMessage.rehydrate(
                entity.getId(),
                entity.getAggregateId(),
                entity.getEventType(),
                entity.getPayload(),
                entity.getOccurredAt(),
                entity.getAttempts(),
                entity.getNextAttemptAt(),
                entity.getPublishedAt()
        );
    }

    public static OutboxMessageJpaEntity toEntity(OutboxMessage domain) {
        return new OutboxMessageJpaEntity(
                domain.getId(),
                domain.getAggregateId(),
                domain.getEventType(),
                domain.getPayloadJson(),
                domain.getOccurredAt(),
                domain.getAttempts(),
                domain.getNextAttemptAt(),
                domain.getPublishedAt()
        );
    }
}
