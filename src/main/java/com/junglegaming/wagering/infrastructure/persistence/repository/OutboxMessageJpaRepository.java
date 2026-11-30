package com.junglegaming.wagering.infrastructure.persistence.repository;

import com.junglegaming.wagering.infrastructure.persistence.entity.OutboxMessageJpaEntity;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;
import java.util.List;

public interface OutboxMessageJpaRepository extends JpaRepository<OutboxMessageJpaEntity, String> {

    @Query(value = """
            SELECT * FROM outbox_messages
            WHERE published_at IS NULL
              AND next_attempt_at <= :now
            ORDER BY next_attempt_at ASC
            LIMIT :limit
            FOR UPDATE SKIP LOCKED
            """, nativeQuery = true)
    List<OutboxMessageJpaEntity> findDueForPublishingForUpdate(@Param("now") Instant now, @Param("limit") int limit);

    long countByPublishedAtIsNull();
}
