package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.InvalidMoneyException;
import com.junglegaming.wagering.domain.exception.InvalidTransactionStateException;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WagerTransactionTest {

    private final Instant now = Instant.now();

    @Test
    @DisplayName("Should create transaction in PENDING status")
    void shouldCreateTransactionInPending() {
        WagerTransaction tx = WagerTransaction.create(
                "tx-1", "provider-a", "ext-1", "provider-a:ext-1",
                "hash-123", "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.BET, Money.from("25.00", "BRL"),
                null, now
        );

        assertThat(tx.getStatus()).isEqualTo(WagerTransactionStatus.PENDING);
        assertThat(tx.isTerminal()).isFalse();
        assertThat(tx.affectsBalance()).isTrue();
        assertThat(tx.matchesPayload("hash-123")).isTrue();
        assertThat(tx.matchesPayload("other-hash")).isFalse();
    }

    @Test
    @DisplayName("Should enforce referenceExternalTransactionId for REFUND and ROLLBACK")
    void shouldRequireReferenceForRefundAndRollback() {
        assertThatThrownBy(() -> WagerTransaction.create(
                "tx-2", "provider-a", "ext-2", "provider-a:ext-2",
                "hash-123", "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.REFUND, Money.from("25.00", "BRL"),
                null, now
        )).isInstanceOf(IllegalArgumentException.class);

        assertThatThrownBy(() -> WagerTransaction.create(
                "tx-3", "provider-a", "ext-3", "provider-a:ext-3",
                "hash-123", "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.ROLLBACK, Money.from("25.00", "BRL"),
                "", now
        )).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    @DisplayName("Should mark transaction as PROCESSED and prevent further transitions")
    void shouldMarkProcessedAndBecomeTerminal() {
        WagerTransaction tx = WagerTransaction.create(
                "tx-1", "provider-a", "ext-1", "provider-a:ext-1",
                "hash-123", "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.BET, Money.from("25.00", "BRL"),
                null, now
        );

        tx.markProcessed(null, now);
        assertThat(tx.getStatus()).isEqualTo(WagerTransactionStatus.PROCESSED);
        assertThat(tx.isTerminal()).isTrue();

        assertThatThrownBy(() -> tx.reject(FailureCode.INSUFFICIENT_FUNDS))
                .isInstanceOf(InvalidTransactionStateException.class);
        assertThatThrownBy(() -> tx.markProcessed(null, now))
                .isInstanceOf(InvalidTransactionStateException.class);
    }

    @Test
    @DisplayName("Should mark transaction as REJECTED with FailureCode and become terminal")
    void shouldRejectAndBecomeTerminal() {
        WagerTransaction tx = WagerTransaction.create(
                "tx-1", "provider-a", "ext-1", "provider-a:ext-1",
                "hash-123", "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.BET, Money.from("25.00", "BRL"),
                null, now
        );

        tx.reject(FailureCode.INSUFFICIENT_FUNDS);
        assertThat(tx.getStatus()).isEqualTo(WagerTransactionStatus.REJECTED);
        assertThat(tx.getFailureCode()).isEqualTo(FailureCode.INSUFFICIENT_FUNDS);
        assertThat(tx.isTerminal()).isTrue();

        assertThatThrownBy(() -> tx.markProcessed(null, now))
                .isInstanceOf(InvalidTransactionStateException.class);
    }

    @Test
    @DisplayName("Should determine ledger direction correctly according to transaction kind")
    void shouldDetermineLedgerDirection() {
        WagerTransaction bet = WagerTransaction.create(
                "tx-1", "provider-a", "ext-1", "provider-a:ext-1", "hash",
                "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.BET, Money.from("20.00", "BRL"), null, now
        );
        assertThat(bet.ledgerDirectionFor(null)).isEqualTo(LedgerDirection.DEBIT);

        WagerTransaction win = WagerTransaction.create(
                "tx-2", "provider-a", "ext-2", "provider-a:ext-2", "hash",
                "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.WIN, Money.from("50.00", "BRL"), null, now
        );
        assertThat(win.ledgerDirectionFor(null)).isEqualTo(LedgerDirection.CREDIT);

        WagerTransaction refund = WagerTransaction.create(
                "tx-3", "provider-a", "ext-3", "provider-a:ext-3", "hash",
                "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.REFUND, Money.from("20.00", "BRL"), "ext-1", now
        );
        assertThat(refund.ledgerDirectionFor(bet)).isEqualTo(LedgerDirection.CREDIT);

        // Rollback of BET should be CREDIT
        WagerTransaction rollbackBet = WagerTransaction.create(
                "tx-4", "provider-a", "ext-4", "provider-a:ext-4", "hash",
                "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.ROLLBACK, Money.from("20.00", "BRL"), "ext-1", now
        );
        assertThat(rollbackBet.ledgerDirectionFor(bet)).isEqualTo(LedgerDirection.CREDIT);

        // Rollback of WIN should be DEBIT
        WagerTransaction rollbackWin = WagerTransaction.create(
                "tx-5", "provider-a", "ext-5", "provider-a:ext-5", "hash",
                "wallet-1", "player-1", "round-1", "game-1",
                WagerTransactionKind.ROLLBACK, Money.from("50.00", "BRL"), "ext-2", now
        );
        assertThat(rollbackWin.ledgerDirectionFor(win)).isEqualTo(LedgerDirection.DEBIT);
    }
}
