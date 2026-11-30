package com.junglegaming.wagering.application.service;

import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.stereotype.Component;

import java.util.concurrent.TimeUnit;

@Component
public class WageringMetrics {

    private final MeterRegistry registry;

    public WageringMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void recordTransactionProcessed(WagerTransactionKind kind, WagerTransactionStatus status) {
        Counter.builder("wagering.transactions.total")
                .tag("kind", kind.name())
                .tag("status", status.name())
                .register(registry)
                .increment();
    }

    public void recordDuplicateDetected(String source) {
        Counter.builder("wagering.idempotency.duplicates.total")
                .tag("source", source)
                .register(registry)
                .increment();
    }

    public void recordIdempotencyConflict() {
        Counter.builder("wagering.idempotency.conflicts.total")
                .register(registry)
                .increment();
    }

    public void recordReconciliationDivergence(String walletId) {
        Counter.builder("wagering.reconciliation.divergences.total")
                .tag("walletId", walletId)
                .register(registry)
                .increment();
    }

    public void recordProcessingLatency(long durationNanos) {
        Timer.builder("wagering.transaction.processing.duration")
                .register(registry)
                .record(durationNanos, TimeUnit.NANOSECONDS);
    }
}
