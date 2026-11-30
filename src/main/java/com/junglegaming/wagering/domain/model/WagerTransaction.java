package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.InvalidMoneyException;
import com.junglegaming.wagering.domain.exception.InvalidTransactionStateException;

import java.time.Instant;
import java.util.Objects;

/**
 * Domain entity representing a wager transaction submitted by a game provider or system internally.
 * Tracks lifecycle, transitions, idempotency payload hash, and references.
 */
public final class WagerTransaction {

    private final String id;
    private final String providerId;
    private final String externalTransactionId;
    private final String idempotencyKey;
    private final String payloadHash;
    private final String walletId;
    private final String playerId;
    private final String roundId;
    private final String gameId;
    private final WagerTransactionKind kind;
    private final Money money;
    private final String referenceExternalTransactionId;
    private final Instant createdAt;

    private WagerTransactionStatus status;
    private String referenceTransactionId;
    private FailureCode failureCode;
    private Instant processedAt;

    private WagerTransaction(
            String id,
            String providerId,
            String externalTransactionId,
            String idempotencyKey,
            String payloadHash,
            String walletId,
            String playerId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            Money money,
            String referenceExternalTransactionId,
            Instant createdAt,
            WagerTransactionStatus status,
            String referenceTransactionId,
            FailureCode failureCode,
            Instant processedAt
    ) {
        this.id = id;
        this.providerId = providerId;
        this.externalTransactionId = externalTransactionId;
        this.idempotencyKey = idempotencyKey;
        this.payloadHash = payloadHash;
        this.walletId = walletId;
        this.playerId = playerId;
        this.roundId = roundId;
        this.gameId = gameId;
        this.kind = kind;
        this.money = money;
        this.referenceExternalTransactionId = referenceExternalTransactionId;
        this.createdAt = createdAt;
        this.status = status;
        this.referenceTransactionId = referenceTransactionId;
        this.failureCode = failureCode;
        this.processedAt = processedAt;
    }

    public static WagerTransaction create(
            String id,
            String providerId,
            String externalTransactionId,
            String idempotencyKey,
            String payloadHash,
            String walletId,
            String playerId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            Money money,
            String referenceExternalTransactionId,
            Instant createdAt
    ) {
        validateRequiredFields(id, providerId, externalTransactionId, idempotencyKey, payloadHash, walletId, playerId, roundId, gameId, kind, money, createdAt);

        if (kind.requiresReference() && (referenceExternalTransactionId == null || referenceExternalTransactionId.isBlank())) {
            throw new IllegalArgumentException(kind + " requires referenceExternalTransactionId");
        }

        if (kind != WagerTransactionKind.LOSS && !money.isPositive()) {
            throw new InvalidMoneyException("Amount must be strictly positive for transaction kind: " + kind);
        }

        return new WagerTransaction(
                id,
                providerId,
                externalTransactionId,
                idempotencyKey,
                payloadHash,
                walletId,
                playerId,
                roundId,
                gameId,
                kind,
                money,
                referenceExternalTransactionId,
                createdAt,
                WagerTransactionStatus.PENDING,
                null,
                null,
                null
        );
    }

    public static WagerTransaction rehydrate(
            String id,
            String providerId,
            String externalTransactionId,
            String idempotencyKey,
            String payloadHash,
            String walletId,
            String playerId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            Money money,
            String referenceExternalTransactionId,
            Instant createdAt,
            WagerTransactionStatus status,
            String referenceTransactionId,
            FailureCode failureCode,
            Instant processedAt
    ) {
        return new WagerTransaction(
                id,
                providerId,
                externalTransactionId,
                idempotencyKey,
                payloadHash,
                walletId,
                playerId,
                roundId,
                gameId,
                kind,
                money,
                referenceExternalTransactionId,
                createdAt,
                status,
                referenceTransactionId,
                failureCode,
                processedAt
        );
    }

    // ---- Transitions ----

    public void markProcessed(String referenceTransactionId, Instant at) {
        assertNotTerminal();
        this.status = WagerTransactionStatus.PROCESSED;
        if (referenceTransactionId != null) {
            this.referenceTransactionId = referenceTransactionId;
        }
        this.processedAt = at != null ? at : Instant.now();
    }

    public void markPendingReference() {
        assertNotTerminal();
        this.status = WagerTransactionStatus.PENDING_REFERENCE;
    }

    public void reject(FailureCode code) {
        assertNotTerminal();
        if (code == null) {
            throw new IllegalArgumentException("FailureCode must not be null when rejecting a transaction");
        }
        this.status = WagerTransactionStatus.REJECTED;
        this.failureCode = code;
        this.processedAt = Instant.now();
    }

    public void fail(FailureCode code) {
        assertNotTerminal();
        if (code == null) {
            throw new IllegalArgumentException("FailureCode must not be null when failing a transaction");
        }
        this.status = WagerTransactionStatus.FAILED;
        this.failureCode = code;
        this.processedAt = Instant.now();
    }

    private void assertNotTerminal() {
        if (this.status.isTerminal()) {
            throw new InvalidTransactionStateException(String.format(
                    "Transaction %s is in terminal state %s and cannot transition",
                    this.id, this.status
            ));
        }
    }

    // ---- Queries ----

    public boolean isTerminal() {
        return this.status.isTerminal();
    }

    public boolean affectsBalance() {
        return this.kind.affectsBalance();
    }

    public boolean requiresReference() {
        return this.kind.requiresReference();
    }

    public boolean matchesPayload(String payloadHash) {
        return Objects.equals(this.payloadHash, payloadHash);
    }

    public LedgerDirection ledgerDirectionFor(WagerTransaction referenced) {
        return switch (this.kind) {
            case BET -> LedgerDirection.DEBIT;
            case WIN, OPENING, REFUND -> LedgerDirection.CREDIT;
            case ROLLBACK -> {
                if (referenced == null) {
                    throw new IllegalArgumentException("Referenced transaction required to determine ROLLBACK direction");
                }
                // Rollback inverts the referenced operation
                yield switch (referenced.kind) {
                    case BET -> LedgerDirection.CREDIT;
                    case WIN, REFUND, OPENING -> LedgerDirection.DEBIT;
                    case LOSS, ROLLBACK -> throw new IllegalArgumentException("Cannot rollback a " + referenced.kind);
                };
            }
            case LOSS -> throw new UnsupportedOperationException("LOSS transaction has no ledger direction");
        };
    }

    public String getId() { return id; }
    public String getProviderId() { return providerId; }
    public String getExternalTransactionId() { return externalTransactionId; }
    public String getIdempotencyKey() { return idempotencyKey; }
    public String getPayloadHash() { return payloadHash; }
    public String getWalletId() { return walletId; }
    public String getPlayerId() { return playerId; }
    public String getRoundId() { return roundId; }
    public String getGameId() { return gameId; }
    public WagerTransactionKind getKind() { return kind; }
    public Money getMoney() { return money; }
    public String getReferenceExternalTransactionId() { return referenceExternalTransactionId; }
    public Instant getCreatedAt() { return createdAt; }
    public WagerTransactionStatus getStatus() { return status; }
    public String getReferenceTransactionId() { return referenceTransactionId; }
    public FailureCode getFailureCode() { return failureCode; }
    public Instant getProcessedAt() { return processedAt; }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof WagerTransaction that)) return false;
        return Objects.equals(id, that.id);
    }

    @Override
    public int hashCode() {
        return Objects.hash(id);
    }

    private static void validateRequiredFields(
            String id,
            String providerId,
            String externalTransactionId,
            String idempotencyKey,
            String payloadHash,
            String walletId,
            String playerId,
            String roundId,
            String gameId,
            WagerTransactionKind kind,
            Money money,
            Instant createdAt
    ) {
        if (id == null || id.isBlank()) throw new IllegalArgumentException("id must not be null or blank");
        if (providerId == null || providerId.isBlank()) throw new IllegalArgumentException("providerId must not be null or blank");
        if (externalTransactionId == null || externalTransactionId.isBlank()) throw new IllegalArgumentException("externalTransactionId must not be null or blank");
        if (idempotencyKey == null || idempotencyKey.isBlank()) throw new IllegalArgumentException("idempotencyKey must not be null or blank");
        if (payloadHash == null || payloadHash.isBlank()) throw new IllegalArgumentException("payloadHash must not be null or blank");
        if (walletId == null || walletId.isBlank()) throw new IllegalArgumentException("walletId must not be null or blank");
        if (playerId == null || playerId.isBlank()) throw new IllegalArgumentException("playerId must not be null or blank");
        if (roundId == null || roundId.isBlank()) throw new IllegalArgumentException("roundId must not be null or blank");
        if (gameId == null || gameId.isBlank()) throw new IllegalArgumentException("gameId must not be null or blank");
        if (kind == null) throw new IllegalArgumentException("kind must not be null");
        if (money == null) throw new IllegalArgumentException("money must not be null");
        if (createdAt == null) throw new IllegalArgumentException("createdAt must not be null");
    }
}
