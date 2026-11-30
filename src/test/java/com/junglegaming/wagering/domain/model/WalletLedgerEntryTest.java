package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InvalidLedgerEntryException;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WalletLedgerEntryTest {

    private final Instant now = Instant.now();

    @Test
    @DisplayName("Should create balanced DEBIT ledger entry")
    void shouldCreateBalancedDebitEntry() {
        Money before = Money.from("100.00", "BRL");
        Money amount = Money.from("30.00", "BRL");
        Money after = Money.from("70.00", "BRL");

        WalletLedgerEntry entry = WalletLedgerEntry.create(
                "entry-1", "wallet-1", "tx-1",
                LedgerDirection.DEBIT, amount, before, after, now
        );

        assertThat(entry.isBalanced()).isTrue();
        assertThat(entry.getDirection()).isEqualTo(LedgerDirection.DEBIT);
        assertThat(entry.getMoney()).isEqualTo(amount);
        assertThat(entry.getBalanceBefore()).isEqualTo(before);
        assertThat(entry.getBalanceAfter()).isEqualTo(after);
    }

    @Test
    @DisplayName("Should create balanced CREDIT ledger entry")
    void shouldCreateBalancedCreditEntry() {
        Money before = Money.from("50.00", "BRL");
        Money amount = Money.from("25.00", "BRL");
        Money after = Money.from("75.00", "BRL");

        WalletLedgerEntry entry = WalletLedgerEntry.create(
                "entry-2", "wallet-1", "tx-2",
                LedgerDirection.CREDIT, amount, before, after, now
        );

        assertThat(entry.isBalanced()).isTrue();
        assertThat(entry.getDirection()).isEqualTo(LedgerDirection.CREDIT);
    }

    @Test
    @DisplayName("Should reject unbalanced ledger entry arithmetic")
    void shouldRejectUnbalancedEntry() {
        Money before = Money.from("100.00", "BRL");
        Money amount = Money.from("30.00", "BRL");
        Money invalidAfter = Money.from("60.00", "BRL"); // 100 - 30 != 60

        assertThatThrownBy(() -> WalletLedgerEntry.create(
                "entry-3", "wallet-1", "tx-3",
                LedgerDirection.DEBIT, amount, before, invalidAfter, now
        ))
                .isInstanceOf(InvalidLedgerEntryException.class)
                .hasMessageContaining("Unbalanced ledger entry");
    }

    @Test
    @DisplayName("Should reject non-positive money for ledger entry")
    void shouldRejectNonPositiveMoney() {
        Money before = Money.from("100.00", "BRL");
        Money zero = Money.zero("BRL");

        assertThatThrownBy(() -> WalletLedgerEntry.create(
                "entry-4", "wallet-1", "tx-4",
                LedgerDirection.DEBIT, zero, before, before, now
        ))
                .isInstanceOf(InvalidLedgerEntryException.class)
                .hasMessageContaining("strictly positive");
    }

    @Test
    @DisplayName("Should reject currency mismatch in ledger entry")
    void shouldRejectCurrencyMismatch() {
        Money before = Money.from("100.00", "BRL");
        Money amount = Money.from("10.00", "USD");
        Money after = Money.from("90.00", "BRL");

        assertThatThrownBy(() -> WalletLedgerEntry.create(
                "entry-5", "wallet-1", "tx-5",
                LedgerDirection.DEBIT, amount, before, after, now
        )).isInstanceOf(CurrencyMismatchException.class);
    }
}
