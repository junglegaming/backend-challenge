package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.application.service.OutboxEventEnqueuer;
import com.junglegaming.wagering.application.service.PayloadHasher;
import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.domain.event.WagerTransactionPendingReferenceEvent;
import com.junglegaming.wagering.domain.event.WagerTransactionProcessedEvent;
import com.junglegaming.wagering.domain.event.WagerTransactionRejectedEvent;
import com.junglegaming.wagering.domain.event.WalletBalanceChangedEvent;
import com.junglegaming.wagering.domain.exception.IdempotencyConflictException;
import com.junglegaming.wagering.domain.exception.InsufficientBalanceException;
import com.junglegaming.wagering.domain.exception.ResourceNotFoundException;
import com.junglegaming.wagering.domain.exception.TransactionRejectedException;
import com.junglegaming.wagering.domain.model.FailureCode;
import com.junglegaming.wagering.domain.model.LedgerDirection;
import com.junglegaming.wagering.domain.model.Money;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;
import com.junglegaming.wagering.infrastructure.persistence.entity.WagerTransactionJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WalletJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.WagerTransactionJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletLedgerEntryJpaRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

@Service
public class ProcessWagerTransactionUseCase {

    private final WalletJpaRepository walletRepository;
    private final WagerTransactionJpaRepository transactionRepository;
    private final WalletLedgerEntryJpaRepository ledgerRepository;
    private final OutboxEventEnqueuer outboxEnqueuer;
    private final PayloadHasher payloadHasher;
    private final WageringMetrics metrics;

    public ProcessWagerTransactionUseCase(
            WalletJpaRepository walletRepository,
            WagerTransactionJpaRepository transactionRepository,
            WalletLedgerEntryJpaRepository ledgerRepository,
            OutboxEventEnqueuer outboxEnqueuer,
            PayloadHasher payloadHasher,
            WageringMetrics metrics
    ) {
        this.walletRepository = walletRepository;
        this.transactionRepository = transactionRepository;
        this.ledgerRepository = ledgerRepository;
        this.outboxEnqueuer = outboxEnqueuer;
        this.payloadHasher = payloadHasher;
        this.metrics = metrics;
    }

    public record Command(
            String providerId,
            String externalTransactionId,
            String idempotencyKey,
            String playerId,
            String walletId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            String amount,
            String currency,
            String referenceExternalTransactionId,
            String correlationId,
            String causationId,
            String source
    ) {}

    public record Result(
            String transactionId,
            WagerTransactionStatus status,
            String balanceAmount,
            String balanceCurrency,
            FailureCode failureCode,
            boolean idempotentReplay
    ) {}

    @Transactional
    public Result execute(Command cmd) {
        long startNanos = System.nanoTime();
        try {
            if (cmd.kind() == WagerTransactionKind.OPENING) {
                throw new TransactionRejectedException("OPENING is an internal transaction kind and cannot be submitted");
            }

            Money money = Money.from(cmd.amount(), cmd.currency());
            String payloadHash = computeBusinessHash(cmd, money);

            // Fast-path idempotency check before acquiring wallet lock
            Optional<WagerTransactionJpaEntity> existingBeforeLock =
                    transactionRepository.findByIdempotencyKey(cmd.idempotencyKey());
            if (existingBeforeLock.isPresent()) {
                return handleReplayOrConflict(existingBeforeLock.get(), payloadHash, cmd.source());
            }

            // Acquire Pessimistic Write Lock on the Wallet (concurrency unit = walletId)
            WalletJpaEntity walletEntity = walletRepository.findByIdForUpdate(cmd.walletId())
                    .orElseThrow(() -> new ResourceNotFoundException("Wallet not found: " + cmd.walletId()));

            // Double-check idempotency inside the wallet lock to handle parallel identical requests
            Optional<WagerTransactionJpaEntity> existingInsideLock =
                    transactionRepository.findByIdempotencyKey(cmd.idempotencyKey());
            if (existingInsideLock.isPresent()) {
                return handleReplayOrConflict(existingInsideLock.get(), payloadHash, cmd.source());
            }

            Optional<WagerTransactionJpaEntity> existingByExternal =
                    transactionRepository.findByProviderIdAndExternalTransactionId(cmd.providerId(), cmd.externalTransactionId());
            if (existingByExternal.isPresent()) {
                return handleReplayOrConflict(existingByExternal.get(), payloadHash, cmd.source());
            }

            Instant now = Instant.now();
            Wallet wallet = DomainPersistenceMapper.toDomain(walletEntity);
            String txId = UUID.randomUUID().toString();

            WagerTransaction tx = WagerTransaction.create(
                    txId,
                    cmd.providerId(),
                    cmd.externalTransactionId(),
                    cmd.idempotencyKey(),
                    payloadHash,
                    cmd.walletId(),
                    cmd.playerId(),
                    cmd.roundId(),
                    cmd.gameId(),
                    cmd.kind(),
                    money,
                    cmd.referenceExternalTransactionId(),
                    now
            );

            String corrId = cmd.correlationId() != null ? cmd.correlationId() : txId;
            return evaluateAndApply(tx, wallet, corrId, cmd.causationId(), now, 0);
        } finally {
            metrics.recordProcessingLatency(System.nanoTime() - startNanos);
        }
    }

    Result evaluateAndApply(
            WagerTransaction tx,
            Wallet wallet,
            String correlationId,
            String causationId,
            Instant now,
            int retryCount
    ) {
        if (!wallet.getPlayerId().equals(tx.getPlayerId())) {
            return rejectAndPersist(tx, wallet, FailureCode.INVALID_PAYLOAD, correlationId, causationId, retryCount);
        }

        if (!wallet.getCurrency().equals(tx.getMoney().getCurrency())) {
            return rejectAndPersist(tx, wallet, FailureCode.CURRENCY_MISMATCH, correlationId, causationId, retryCount);
        }

        WagerTransaction referencedTx = null;
        if (tx.requiresReference()) {
            Optional<WagerTransactionJpaEntity> refEntityOpt = transactionRepository
                    .findByProviderIdAndExternalTransactionId(tx.getProviderId(), tx.getReferenceExternalTransactionId());

            if (refEntityOpt.isEmpty()
                    || refEntityOpt.get().getStatus() == WagerTransactionStatus.PENDING
                    || refEntityOpt.get().getStatus() == WagerTransactionStatus.PENDING_REFERENCE) {
                tx.markPendingReference();
                Instant nextRetryAt = now.plusSeconds(2);
                transactionRepository.save(DomainPersistenceMapper.toEntity(tx, null, retryCount, nextRetryAt));
                outboxEnqueuer.enqueue(WagerTransactionPendingReferenceEvent.from(
                        UUID.randomUUID().toString(), tx, correlationId, causationId, now
                ));
                metrics.recordTransactionProcessed(tx.getKind(), tx.getStatus());
                return new Result(
                        tx.getId(),
                        tx.getStatus(),
                        wallet.getBalance().getAmount(),
                        wallet.getCurrency(),
                        null,
                        false
                );
            }

            referencedTx = DomainPersistenceMapper.toDomain(refEntityOpt.get());
            FailureCode refValidationError = validateReference(tx, referencedTx);
            if (refValidationError != null) {
                return rejectAndPersist(tx, wallet, refValidationError, correlationId, causationId, retryCount);
            }
        }

        WalletLedgerEntry ledgerEntry = null;
        if (tx.affectsBalance()) {
            try {
                LedgerDirection direction = tx.ledgerDirectionFor(referencedTx);
                String entryId = UUID.randomUUID().toString();
                if (direction == LedgerDirection.DEBIT) {
                    ledgerEntry = wallet.debit(tx.getMoney(), tx.getId(), entryId, now);
                } else {
                    ledgerEntry = wallet.credit(tx.getMoney(), tx.getId(), entryId, now);
                }
            } catch (InsufficientBalanceException ex) {
                FailureCode code = (tx.getKind() == WagerTransactionKind.ROLLBACK)
                        ? FailureCode.NEGATIVE_BALANCE_PREVENTED
                        : FailureCode.INSUFFICIENT_FUNDS;
                return rejectAndPersist(tx, wallet, code, correlationId, causationId, retryCount);
            }
        }

        String refTxId = referencedTx != null ? referencedTx.getId() : null;
        tx.markProcessed(refTxId, now);

        if (ledgerEntry != null) {
            walletRepository.save(DomainPersistenceMapper.toEntity(wallet));
        }

        transactionRepository.save(DomainPersistenceMapper.toEntity(
                tx,
                new BigDecimal(wallet.getBalance().getAmount()),
                retryCount,
                null
        ));

        if (ledgerEntry != null) {
            ledgerRepository.save(DomainPersistenceMapper.toEntity(ledgerEntry));
            outboxEnqueuer.enqueue(WalletBalanceChangedEvent.from(
                    UUID.randomUUID().toString(), wallet, ledgerEntry, correlationId, causationId
            ));
        }

        outboxEnqueuer.enqueue(WagerTransactionProcessedEvent.from(
                UUID.randomUUID().toString(), tx, correlationId, causationId
        ));

        metrics.recordTransactionProcessed(tx.getKind(), tx.getStatus());

        return new Result(
                tx.getId(),
                tx.getStatus(),
                wallet.getBalance().getAmount(),
                wallet.getCurrency(),
                null,
                false
        );
    }

    private FailureCode validateReference(WagerTransaction tx, WagerTransaction ref) {
        if (ref.getStatus() != WagerTransactionStatus.PROCESSED) {
            return FailureCode.INVALID_REFERENCE;
        }
        if (!ref.getProviderId().equals(tx.getProviderId())
                || !ref.getPlayerId().equals(tx.getPlayerId())
                || !ref.getWalletId().equals(tx.getWalletId())
                || !ref.getRoundId().equals(tx.getRoundId())
                || !ref.getMoney().getCurrency().equals(tx.getMoney().getCurrency())) {
            return FailureCode.INVALID_REFERENCE;
        }

        if (tx.getKind() == WagerTransactionKind.REFUND && ref.getKind() != WagerTransactionKind.BET) {
            return FailureCode.INVALID_REFERENCE;
        }
        if (tx.getKind() == WagerTransactionKind.ROLLBACK
                && ref.getKind() != WagerTransactionKind.BET
                && ref.getKind() != WagerTransactionKind.WIN
                && ref.getKind() != WagerTransactionKind.REFUND) {
            return FailureCode.INVALID_REFERENCE;
        }

        if (!tx.getMoney().equals(ref.getMoney())) {
            return FailureCode.AMOUNT_MISMATCH;
        }

        boolean alreadyReversed = transactionRepository.existsByReferenceTransactionIdAndKindAndStatus(
                ref.getId(), tx.getKind(), WagerTransactionStatus.PROCESSED
        );
        if (alreadyReversed) {
            return FailureCode.REFERENCE_ALREADY_REVERSED;
        }

        return null;
    }

    private Result rejectAndPersist(
            WagerTransaction tx,
            Wallet wallet,
            FailureCode failureCode,
            String correlationId,
            String causationId,
            int retryCount
    ) {
        tx.reject(failureCode);
        transactionRepository.save(DomainPersistenceMapper.toEntity(
                tx,
                new BigDecimal(wallet.getBalance().getAmount()),
                retryCount,
                null
        ));
        outboxEnqueuer.enqueue(WagerTransactionRejectedEvent.from(
                UUID.randomUUID().toString(), tx, correlationId, causationId
        ));
        metrics.recordTransactionProcessed(tx.getKind(), tx.getStatus());

        return new Result(
                tx.getId(),
                tx.getStatus(),
                wallet.getBalance().getAmount(),
                wallet.getCurrency(),
                failureCode,
                false
        );
    }

    private Result handleReplayOrConflict(WagerTransactionJpaEntity existing, String payloadHash, String source) {
        if (!existing.getPayloadHash().equals(payloadHash)) {
            metrics.recordIdempotencyConflict();
            throw new IdempotencyConflictException(
                    "Idempotency key '" + existing.getIdempotencyKey() + "' was already used with a different payload"
            );
        }
        metrics.recordDuplicateDetected(source != null ? source : "UNKNOWN");
        String balanceAmount = existing.getBalanceAfter() != null
                ? existing.getBalanceAfter().toPlainString()
                : null;
        return new Result(
                existing.getId(),
                existing.getStatus(),
                balanceAmount,
                existing.getCurrency(),
                existing.getFailureCode(),
                true
        );
    }

    private String computeBusinessHash(Command cmd, Money money) {
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("providerId", cmd.providerId());
        fields.put("externalTransactionId", cmd.externalTransactionId());
        fields.put("playerId", cmd.playerId());
        fields.put("walletId", cmd.walletId());
        fields.put("roundId", cmd.roundId());
        fields.put("gameId", cmd.gameId());
        fields.put("kind", cmd.kind().name());
        fields.put("amount", money.getAmount());
        fields.put("currency", money.getCurrency());
        fields.put("referenceExternalTransactionId", cmd.referenceExternalTransactionId());
        return payloadHasher.hash(fields);
    }
}
