package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InvalidLedgerEntryException;

import java.time.Instant;
import java.util.Objects;

/**
 * Immutable record of a single financial movement affecting a wallet.
 * Every balance change MUST have an associated ledger entry.
 */
public final class WalletLedgerEntry {

    private final String id;
    private final String walletId;
    private final String transactionId;
    private final LedgerDirection direction;
    private final Money money;
    private final Money balanceBefore;
    private final Money balanceAfter;
    private final Instant createdAt;

    private WalletLedgerEntry(
            String id,
            String walletId,
            String transactionId,
            LedgerDirection direction,
            Money money,
            Money balanceBefore,
            Money balanceAfter,
            Instant createdAt
    ) {
        this.id = id;
        this.walletId = walletId;
        this.transactionId = transactionId;
        this.direction = direction;
        this.money = money;
        this.balanceBefore = balanceBefore;
        this.balanceAfter = balanceAfter;
        this.createdAt = createdAt;
    }

    public static WalletLedgerEntry create(
            String id,
            String walletId,
            String transactionId,
            LedgerDirection direction,
            Money money,
            Money balanceBefore,
            Money balanceAfter,
            Instant createdAt
    ) {
        validateRequiredFields(id, walletId, transactionId, direction, money, balanceBefore, balanceAfter, createdAt);

        if (!money.isPositive()) {
            throw new InvalidLedgerEntryException("Ledger entry amount must be strictly positive: " + money);
        }

        assertConsistentCurrencies(money, balanceBefore, balanceAfter);

        WalletLedgerEntry entry = new WalletLedgerEntry(
                id,
                walletId,
                transactionId,
                direction,
                money,
                balanceBefore,
                balanceAfter,
                createdAt
        );

        if (!entry.isBalanced()) {
            throw new InvalidLedgerEntryException(String.format(
                    "Unbalanced ledger entry for wallet %s: direction=%s, balanceBefore=%s, amount=%s, balanceAfter=%s",
                    walletId, direction, balanceBefore, money, balanceAfter
            ));
        }

        return entry;
    }

    public static WalletLedgerEntry rehydrate(
            String id,
            String walletId,
            String transactionId,
            LedgerDirection direction,
            Money money,
            Money balanceBefore,
            Money balanceAfter,
            Instant createdAt
    ) {
        validateRequiredFields(id, walletId, transactionId, direction, money, balanceBefore, balanceAfter, createdAt);
        return new WalletLedgerEntry(
                id,
                walletId,
                transactionId,
                direction,
                money,
                balanceBefore,
                balanceAfter,
                createdAt
        );
    }

    public boolean isBalanced() {
        if (direction == LedgerDirection.CREDIT) {
            return balanceBefore.add(money).equals(balanceAfter);
        } else if (direction == LedgerDirection.DEBIT) {
            return balanceBefore.subtract(money).equals(balanceAfter);
        }
        return false;
    }

    public String getId() {
        return id;
    }

    public String getWalletId() {
        return walletId;
    }

    public String getTransactionId() {
        return transactionId;
    }

    public LedgerDirection getDirection() {
        return direction;
    }

    public Money getMoney() {
        return money;
    }

    public Money getBalanceBefore() {
        return balanceBefore;
    }

    public Money getBalanceAfter() {
        return balanceAfter;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof WalletLedgerEntry that)) return false;
        return Objects.equals(id, that.id);
    }

    @Override
    public int hashCode() {
        return Objects.hash(id);
    }

    @Override
    public String toString() {
        return "WalletLedgerEntry{" +
                "id='" + id + '\'' +
                ", walletId='" + walletId + '\'' +
                ", transactionId='" + transactionId + '\'' +
                ", direction=" + direction +
                ", money=" + money +
                ", balanceBefore=" + balanceBefore +
                ", balanceAfter=" + balanceAfter +
                ", createdAt=" + createdAt +
                '}';
    }

    private static void validateRequiredFields(
            String id,
            String walletId,
            String transactionId,
            LedgerDirection direction,
            Money money,
            Money balanceBefore,
            Money balanceAfter,
            Instant createdAt
    ) {
        if (id == null || id.isBlank()) throw new InvalidLedgerEntryException("id must not be null or blank");
        if (walletId == null || walletId.isBlank()) throw new InvalidLedgerEntryException("walletId must not be null or blank");
        if (transactionId == null || transactionId.isBlank()) throw new InvalidLedgerEntryException("transactionId must not be null or blank");
        if (direction == null) throw new InvalidLedgerEntryException("direction must not be null");
        if (money == null) throw new InvalidLedgerEntryException("money must not be null");
        if (balanceBefore == null) throw new InvalidLedgerEntryException("balanceBefore must not be null");
        if (balanceAfter == null) throw new InvalidLedgerEntryException("balanceAfter must not be null");
        if (createdAt == null) throw new InvalidLedgerEntryException("createdAt must not be null");
    }

    private static void assertConsistentCurrencies(Money money, Money balanceBefore, Money balanceAfter) {
        if (!money.getCurrency().equals(balanceBefore.getCurrency()) ||
                !money.getCurrency().equals(balanceAfter.getCurrency())) {
            throw new CurrencyMismatchException(String.format(
                    "Currencies mismatch in ledger entry: money=%s, balanceBefore=%s, balanceAfter=%s",
                    money.getCurrency(), balanceBefore.getCurrency(), balanceAfter.getCurrency()
            ));
        }
    }
}
