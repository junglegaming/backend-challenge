package com.junglegaming.wagering.infrastructure.persistence.repository;

import com.junglegaming.wagering.infrastructure.persistence.entity.WalletLedgerEntryJpaEntity;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;
import java.util.List;

public interface WalletLedgerEntryJpaRepository extends JpaRepository<WalletLedgerEntryJpaEntity, String> {

    List<WalletLedgerEntryJpaEntity> findByWalletIdOrderByCreatedAtAscIdAsc(String walletId, Pageable pageable);

    @Query("""
            SELECT e FROM WalletLedgerEntryJpaEntity e
            WHERE e.walletId = :walletId
              AND (e.createdAt > :cursorTime OR (e.createdAt = :cursorTime AND e.id > :cursorId))
            ORDER BY e.createdAt ASC, e.id ASC
            """)
    List<WalletLedgerEntryJpaEntity> findAfterCursor(
            @Param("walletId") String walletId,
            @Param("cursorTime") Instant cursorTime,
            @Param("cursorId") String cursorId,
            Pageable pageable
    );

    List<WalletLedgerEntryJpaEntity> findAllByWalletIdOrderByCreatedAtAscIdAsc(String walletId);
}
