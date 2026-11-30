package com.junglegaming.wagering.infrastructure.persistence.repository;

import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import com.junglegaming.wagering.infrastructure.persistence.entity.WagerTransactionJpaEntity;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

public interface WagerTransactionJpaRepository extends JpaRepository<WagerTransactionJpaEntity, String> {

    Optional<WagerTransactionJpaEntity> findByIdempotencyKey(String idempotencyKey);

    Optional<WagerTransactionJpaEntity> findByProviderIdAndExternalTransactionId(String providerId, String externalTransactionId);

    boolean existsByReferenceTransactionIdAndKindAndStatus(
            String referenceTransactionId,
            WagerTransactionKind kind,
            WagerTransactionStatus status
    );

    @Query(value = """
            SELECT * FROM wager_transactions
            WHERE status = 'PENDING_REFERENCE'
              AND (next_retry_at IS NULL OR next_retry_at <= :now)
            ORDER BY created_at ASC
            LIMIT :limit
            FOR UPDATE SKIP LOCKED
            """, nativeQuery = true)
    List<WagerTransactionJpaEntity> findDuePendingReferenceForUpdate(@Param("now") Instant now, @Param("limit") int limit);
}
