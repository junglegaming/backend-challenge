package com.junglegaming.wagering.application.service;

import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.DistributionSummary;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.stereotype.Component;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

@Component
public class WageringMetrics {

    private final MeterRegistry registry;
    private final AtomicInteger outboxPending;

    public WageringMetrics(MeterRegistry registry) {
        this.registry = registry;
        this.outboxPending = new AtomicInteger(0);
        registry.gauge("wagering.outbox.pending", this.outboxPending);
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

    public void recordOutboxPublished(String eventType) {
        Counter.builder("wagering.outbox.published.total")
                .tag("eventType", eventType)
                .register(registry)
                .increment();
    }

    public void recordOutboxRetry(String eventType) {
        Counter.builder("wagering.outbox.retries.total")
                .tag("eventType", eventType)
                .register(registry)
                .increment();
    }

    public void recordOutboxLagSeconds(long lagSeconds) {
        DistributionSummary.builder("wagering.outbox.lag.seconds")
                .register(registry)
                .record(Math.max(0L, lagSeconds));
    }

    public void setOutboxPending(int count) {
        outboxPending.set(count);
    }

    public void recordSqsDuplicate() {
        Counter.builder("wagering.sqs.duplicates.total")
                .register(registry)
                .increment();
    }

    public void recordSqsRetry() {
        Counter.builder("wagering.sqs.retries.total")
                .register(registry)
                .increment();
    }

    public void recordSqsDlq(String reason) {
        Counter.builder("wagering.sqs.dlq.total")
                .tag("reason", reason)
                .register(registry)
                .increment();
    }

    public void recordLockConflict() {
        Counter.builder("wagering.lock.conflicts.total")
                .register(registry)
                .increment();
    }
}
