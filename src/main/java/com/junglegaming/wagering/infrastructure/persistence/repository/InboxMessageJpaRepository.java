package com.junglegaming.wagering.infrastructure.persistence.repository;

import com.junglegaming.wagering.infrastructure.persistence.entity.InboxMessageId;
import com.junglegaming.wagering.infrastructure.persistence.entity.InboxMessageJpaEntity;
import org.springframework.data.jpa.repository.JpaRepository;

import java.util.Optional;

public interface InboxMessageJpaRepository extends JpaRepository<InboxMessageJpaEntity, InboxMessageId> {

    Optional<InboxMessageJpaEntity> findByConsumerNameAndMessageId(String consumerName, String messageId);
}
