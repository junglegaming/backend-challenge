package com.junglegaming.wagering.infrastructure.scheduling;

import com.junglegaming.wagering.application.usecase.ProcessPendingReferencesUseCase;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(prefix = "wagering.pending-reference", name = "enabled", havingValue = "true", matchIfMissing = true)
public class PendingReferenceScheduler {

    private static final Logger log = LoggerFactory.getLogger(PendingReferenceScheduler.class);

    private final ProcessPendingReferencesUseCase processPendingReferencesUseCase;

    public PendingReferenceScheduler(ProcessPendingReferencesUseCase processPendingReferencesUseCase) {
        this.processPendingReferencesUseCase = processPendingReferencesUseCase;
    }

    @Scheduled(
            fixedDelayString = "${wagering.pending-reference.poll-interval-ms:1000}",
            initialDelayString = "${wagering.pending-reference.initial-delay-ms:2000}"
    )
    public void processDueReferences() {
        int processed = processPendingReferencesUseCase.processDuePendingReferences();
        if (processed > 0) {
            log.info("Reprocessed {} pending-reference transactions", processed);
        }
    }
}
