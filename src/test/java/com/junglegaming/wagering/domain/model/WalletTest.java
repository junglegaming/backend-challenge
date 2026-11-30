package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InsufficientBalanceException;
import com.junglegaming.wagering.domain.exception.InvalidMoneyException;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WalletTest {

    private final Instant now = Instant.now();

    @Test
    @DisplayName("Should open wallet with version 1 and given initial balance")
    void shouldOpenWallet() {
        Money initial = Money.from("100.00", "BRL");
        Wallet wallet = Wallet.open("wallet-1", "player-1", initial, now);

        assertThat(wallet.getId()).isEqualTo("wallet-1");
        assertThat(wallet.getPlayerId()).isEqualTo("player-1");
        assertThat(wallet.getCurrency()).isEqualTo("BRL");
        assertThat(wallet.getBalance()).isEqualTo(initial);
        assertThat(wallet.getVersion()).isEqualTo(1L);
        assertThat(wallet.getCreatedAt()).isEqualTo(now);
        assertThat(wallet.getUpdatedAt()).isEqualTo(now);
    }

    @Test
    @DisplayName("Should debit wallet, increment version, and produce DEBIT ledger entry")
    void shouldDebitWallet() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("100.00", "BRL"), now);
        Money debitAmount = Money.from("40.00", "BRL");

        WalletLedgerEntry entry = wallet.debit(debitAmount, "tx-1", "entry-1", now);

        assertThat(wallet.getBalance()).isEqualTo(Money.from("60.00", "BRL"));
        assertThat(wallet.getVersion()).isEqualTo(2L);
        assertThat(entry.getDirection()).isEqualTo(LedgerDirection.DEBIT);
        assertThat(entry.getMoney()).isEqualTo(debitAmount);
        assertThat(entry.getBalanceBefore()).isEqualTo(Money.from("100.00", "BRL"));
        assertThat(entry.getBalanceAfter()).isEqualTo(Money.from("60.00", "BRL"));
    }

    @Test
    @DisplayName("Should credit wallet, increment version, and produce CREDIT ledger entry")
    void shouldCreditWallet() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("50.00", "BRL"), now);
        Money creditAmount = Money.from("25.00", "BRL");

        WalletLedgerEntry entry = wallet.credit(creditAmount, "tx-2", "entry-2", now);

        assertThat(wallet.getBalance()).isEqualTo(Money.from("75.00", "BRL"));
        assertThat(wallet.getVersion()).isEqualTo(2L);
        assertThat(entry.getDirection()).isEqualTo(LedgerDirection.CREDIT);
        assertThat(entry.getMoney()).isEqualTo(creditAmount);
        assertThat(entry.getBalanceBefore()).isEqualTo(Money.from("50.00", "BRL"));
        assertThat(entry.getBalanceAfter()).isEqualTo(Money.from("75.00", "BRL"));
    }

    @Test
    @DisplayName("Should reject debit when balance is insufficient without mutating state")
    void shouldRejectDebitOnInsufficientBalance() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("50.00", "BRL"), now);
        Money requestedDebit = Money.from("80.00", "BRL");

        assertThatThrownBy(() -> wallet.debit(requestedDebit, "tx-3", "entry-3", now))
                .isInstanceOf(InsufficientBalanceException.class)
                .hasMessageContaining("Insufficient balance");

        // State remains completely untouched
        assertThat(wallet.getBalance()).isEqualTo(Money.from("50.00", "BRL"));
        assertThat(wallet.getVersion()).isEqualTo(1L);
    }

    @Test
    @DisplayName("Should reject debit or credit with currency mismatch")
    void shouldRejectOnCurrencyMismatch() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("50.00", "BRL"), now);
        Money usd = Money.from("10.00", "USD");

        assertThatThrownBy(() -> wallet.debit(usd, "tx-4", "entry-4", now))
                .isInstanceOf(CurrencyMismatchException.class);

        assertThatThrownBy(() -> wallet.credit(usd, "tx-5", "entry-5", now))
                .isInstanceOf(CurrencyMismatchException.class);

        assertThat(wallet.getBalance()).isEqualTo(Money.from("50.00", "BRL"));
        assertThat(wallet.getVersion()).isEqualTo(1L);
    }

    @Test
    @DisplayName("Should reject non-positive amounts on debit and credit")
    void shouldRejectNonPositiveDebitAndCredit() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("50.00", "BRL"), now);

        assertThatThrownBy(() -> wallet.debit(Money.zero("BRL"), "tx-6", "entry-6", now))
                .isInstanceOf(InvalidMoneyException.class);

        assertThatThrownBy(() -> wallet.credit(Money.zero("BRL"), "tx-7", "entry-7", now))
                .isInstanceOf(InvalidMoneyException.class);
    }

    @Test
    @DisplayName("Should create opening ledger entry for positive initial balance")
    void shouldCreateOpeningLedgerEntry() {
        Wallet wallet = Wallet.open("wallet-1", "player-1", Money.from("500.00", "BRL"), now);
        WalletLedgerEntry opening = wallet.createOpeningLedgerEntry("opening-tx-1", "entry-open-1");

        assertThat(opening.getDirection()).isEqualTo(LedgerDirection.CREDIT);
        assertThat(opening.getMoney()).isEqualTo(Money.from("500.00", "BRL"));
        assertThat(opening.getBalanceBefore()).isEqualTo(Money.zero("BRL"));
        assertThat(opening.getBalanceAfter()).isEqualTo(Money.from("500.00", "BRL"));
        assertThat(opening.isBalanced()).isTrue();
    }
}
