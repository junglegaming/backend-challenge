package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.application.service.OutboxEventEnqueuer;
import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.domain.event.WagerTransactionRejectedEvent;
import com.junglegaming.wagering.domain.model.FailureCode;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.infrastructure.persistence.entity.WagerTransactionJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WalletJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.WagerTransactionJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletJpaRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

@Service
public class ProcessPendingReferencesUseCase {

    private static final int MAX_RETRIES = 6;
    private static final int BATCH_SIZE = 50;

    private final WagerTransactionJpaRepository transactionRepository;
    private final WalletJpaRepository walletRepository;
    private final ProcessWagerTransactionUseCase processWagerTransactionUseCase;
    private final OutboxEventEnqueuer outboxEnqueuer;
    private final WageringMetrics metrics;

    public ProcessPendingReferencesUseCase(
            WagerTransactionJpaRepository transactionRepository,
            WalletJpaRepository walletRepository,
            ProcessWagerTransactionUseCase processWagerTransactionUseCase,
            OutboxEventEnqueuer outboxEnqueuer,
            WageringMetrics metrics
    ) {
        this.transactionRepository = transactionRepository;
        this.walletRepository = walletRepository;
        this.processWagerTransactionUseCase = processWagerTransactionUseCase;
        this.outboxEnqueuer = outboxEnqueuer;
        this.metrics = metrics;
    }

    @Transactional
    public int processDuePendingReferences() {
        Instant now = Instant.now();
        List<WagerTransactionJpaEntity> dueList =
                transactionRepository.findDuePendingReferenceForUpdate(now, BATCH_SIZE);

        int processedCount = 0;
        for (WagerTransactionJpaEntity entity : dueList) {
            Optional<WagerTransactionJpaEntity> refOpt = transactionRepository
                    .findByProviderIdAndExternalTransactionId(
                            entity.getProviderId(),
                            entity.getReferenceExternalTransactionId()
                    );

            if (refOpt.isEmpty()
                    || refOpt.get().getStatus() == WagerTransactionStatus.PENDING
                    || refOpt.get().getStatus() == WagerTransactionStatus.PENDING_REFERENCE) {

                int nextRetry = entity.getRetryCount() + 1;
                if (nextRetry >= MAX_RETRIES) {
                    WalletJpaEntity walletEntity = walletRepository.findByIdForUpdate(entity.getWalletId()).orElseThrow();
                    WagerTransaction tx = DomainPersistenceMapper.toDomain(entity);
                    tx.reject(FailureCode.REFERENCE_NOT_FOUND);

                    transactionRepository.save(DomainPersistenceMapper.toEntity(
                            tx, walletEntity.getBalance(), nextRetry, null
                    ));
                    outboxEnqueuer.enqueue(WagerTransactionRejectedEvent.from(
                            UUID.randomUUID().toString(), tx, tx.getId(), tx.getId()
                    ));
                    metrics.recordTransactionProcessed(tx.getKind(), tx.getStatus());
                } else {
                    long backoffSeconds = Math.min(60L, 2L << Math.min(nextRetry - 1, 5));
                    entity.setRetryCount(nextRetry);
                    entity.setNextRetryAt(now.plusSeconds(backoffSeconds));
                    transactionRepository.save(entity);
                }
            } else {
                WalletJpaEntity walletEntity = walletRepository.findByIdForUpdate(entity.getWalletId()).orElseThrow();
                Wallet wallet = DomainPersistenceMapper.toDomain(walletEntity);
                WagerTransaction tx = DomainPersistenceMapper.toDomain(entity);
                processWagerTransactionUseCase.evaluateAndApply(
                        tx, wallet, tx.getId(), tx.getId(), now, entity.getRetryCount() + 1
                );
            }
            processedCount++;
        }

        return processedCount;
    }
}
