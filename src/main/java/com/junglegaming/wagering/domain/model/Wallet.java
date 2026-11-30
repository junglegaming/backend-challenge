package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InsufficientBalanceException;
import com.junglegaming.wagering.domain.exception.InvalidMoneyException;

import java.time.Instant;
import java.util.Objects;

/**
 * Aggregate Root representing a player's financial wallet for a specific currency.
 * Encapsulates financial invariants: non-negative balance, version tracking, and currency parity.
 */
public final class Wallet {

    private final String id;
    private final String playerId;
    private final String currency;
    private Money balance;
    private long version;
    private final Instant createdAt;
    private Instant updatedAt;

    private Wallet(
            String id,
            String playerId,
            String currency,
            Money balance,
            long version,
            Instant createdAt,
            Instant updatedAt
    ) {
        this.id = id;
        this.playerId = playerId;
        this.currency = currency;
        this.balance = balance;
        this.version = version;
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
    }

    public static Wallet open(String id, String playerId, Money initialBalance) {
        return open(id, playerId, initialBalance, Instant.now());
    }

    public static Wallet open(String id, String playerId, Money initialBalance, Instant createdAt) {
        if (id == null || id.isBlank()) {
            throw new IllegalArgumentException("Wallet id must not be null or blank");
        }
        if (playerId == null || playerId.isBlank()) {
            throw new IllegalArgumentException("PlayerId must not be null or blank");
        }
        if (initialBalance == null) {
            throw new InvalidMoneyException("Initial balance must not be null");
        }
        if (initialBalance.isNegative()) {
            throw new InvalidMoneyException("Initial balance cannot be negative: " + initialBalance);
        }
        Instant now = createdAt != null ? createdAt : Instant.now();

        return new Wallet(
                id,
                playerId,
                initialBalance.getCurrency(),
                initialBalance,
                1L,
                now,
                now
        );
    }

    public static Wallet rehydrate(
            String id,
            String playerId,
            String currency,
            Money balance,
            long version,
            Instant createdAt,
            Instant updatedAt
    ) {
        return new Wallet(
                id,
                playerId,
                currency,
                balance,
                version,
                createdAt,
                updatedAt
        );
    }

    /**
     * Debits an amount from the wallet, incrementing version and generating a LedgerEntry.
     * Throws InsufficientBalanceException if debit would result in negative balance.
     */
    public WalletLedgerEntry debit(Money amount, String transactionId, String ledgerEntryId, Instant occurredAt) {
        if (amount == null || !amount.isPositive()) {
            throw new InvalidMoneyException("Debit amount must be strictly positive: " + amount);
        }
        assertSameCurrency(amount);

        if (this.balance.isLessThan(amount)) {
            throw new InsufficientBalanceException(String.format(
                    "Insufficient balance in wallet %s: current balance %s, requested debit %s",
                    this.id, this.balance, amount
            ));
        }

        Money balanceBefore = this.balance;
        this.balance = this.balance.subtract(amount);
        this.version++;
        this.updatedAt = occurredAt != null ? occurredAt : Instant.now();

        return WalletLedgerEntry.create(
                ledgerEntryId,
                this.id,
                transactionId,
                LedgerDirection.DEBIT,
                amount,
                balanceBefore,
                this.balance,
                this.updatedAt
        );
    }

    /**
     * Credits an amount to the wallet, incrementing version and generating a LedgerEntry.
     */
    public WalletLedgerEntry credit(Money amount, String transactionId, String ledgerEntryId, Instant occurredAt) {
        if (amount == null || !amount.isPositive()) {
            throw new InvalidMoneyException("Credit amount must be strictly positive: " + amount);
        }
        assertSameCurrency(amount);

        Money balanceBefore = this.balance;
        this.balance = this.balance.add(amount);
        this.version++;
        this.updatedAt = occurredAt != null ? occurredAt : Instant.now();

        return WalletLedgerEntry.create(
                ledgerEntryId,
                this.id,
                transactionId,
                LedgerDirection.CREDIT,
                amount,
                balanceBefore,
                this.balance,
                this.updatedAt
        );
    }

    /**
     * Creates an initial ledger entry for non-zero initial balance upon wallet opening.
     */
    public WalletLedgerEntry createOpeningLedgerEntry(String openingTransactionId, String ledgerEntryId) {
        if (this.balance.isZero()) {
            throw new IllegalStateException("Opening ledger entry can only be created for positive initial balance");
        }
        Money zero = Money.zero(this.currency);
        return WalletLedgerEntry.create(
                ledgerEntryId,
                this.id,
                openingTransactionId,
                LedgerDirection.CREDIT,
                this.balance,
                zero,
                this.balance,
                this.createdAt
        );
    }

    public void assertSameCurrency(Money other) {
        if (other == null) {
            throw new CurrencyMismatchException("Money must not be null");
        }
        if (!this.currency.equals(other.getCurrency())) {
            throw new CurrencyMismatchException(String.format(
                    "Currency mismatch for wallet %s: expected %s but received %s",
                    this.id, this.currency, other.getCurrency()
            ));
        }
    }

    public String getId() {
        return id;
    }

    public String getPlayerId() {
        return playerId;
    }

    public String getCurrency() {
        return currency;
    }

    public Money getBalance() {
        return balance;
    }

    public long getVersion() {
        return version;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof Wallet wallet)) return false;
        return Objects.equals(id, wallet.id);
    }

    @Override
    public int hashCode() {
        return Objects.hash(id);
    }

    @Override
    public String toString() {
        return "Wallet{" +
                "id='" + id + '\'' +
                ", playerId='" + playerId + '\'' +
                ", currency='" + currency + '\'' +
                ", balance=" + balance +
                ", version=" + version +
                ", createdAt=" + createdAt +
                ", updatedAt=" + updatedAt +
                '}';
    }
}
