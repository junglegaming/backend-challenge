package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InvalidMoneyException;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class MoneyTest {

    @Test
    @DisplayName("Should create Money from valid decimal string with exact scale 2")
    void shouldCreateMoneyFromValidString() {
        Money money = Money.from("25.00", "BRL");
        assertThat(money.getAmount()).isEqualTo("25.00");
        assertThat(money.getCurrency()).isEqualTo("BRL");

        Money moneyOneDecimal = Money.from("25.5", "BRL");
        assertThat(moneyOneDecimal.getAmount()).isEqualTo("25.50");

        Money moneyNoDecimal = Money.from("25", "BRL");
        assertThat(moneyNoDecimal.getAmount()).isEqualTo("25.00");
    }

    @Test
    @DisplayName("Should reject negative money on factory from")
    void shouldRejectNegativeMoneyOnFrom() {
        assertThatThrownBy(() -> Money.from("-0.01", "BRL"))
                .isInstanceOf(InvalidMoneyException.class)
                .hasMessageContaining("must not be negative");
    }

    @ParameterizedTest
    @ValueSource(strings = {"10.001", "1e5", "1E2", "NaN", "Infinity", "abc", "", "   "})
    @DisplayName("Should reject invalid decimal strings")
    void shouldRejectInvalidDecimalStrings(String invalidAmount) {
        assertThatThrownBy(() -> Money.from(invalidAmount, "BRL"))
                .isInstanceOf(InvalidMoneyException.class);
    }

    @Test
    @DisplayName("Should reject invalid ISO-4217 currency codes")
    void shouldRejectInvalidCurrency() {
        assertThatThrownBy(() -> Money.from("10.00", "INVALID"))
                .isInstanceOf(InvalidMoneyException.class)
                .hasMessageContaining("Invalid ISO-4217 currency code");
    }

    @Test
    @DisplayName("Should correctly perform arithmetic operations")
    void shouldPerformArithmeticOperations() {
        Money m1 = Money.from("100.50", "BRL");
        Money m2 = Money.from("25.25", "BRL");

        Money sum = m1.add(m2);
        assertThat(sum.getAmount()).isEqualTo("125.75");

        Money diff = m1.subtract(m2);
        assertThat(diff.getAmount()).isEqualTo("75.25");

        Money negated = m2.negate();
        assertThat(negated.getAmount()).isEqualTo("-25.25");
        assertThat(negated.isNegative()).isTrue();
    }

    @Test
    @DisplayName("Should fail operations between different currencies")
    void shouldFailOnCurrencyMismatch() {
        Money brl = Money.from("100.00", "BRL");
        Money usd = Money.from("100.00", "USD");

        assertThatThrownBy(() -> brl.add(usd))
                .isInstanceOf(CurrencyMismatchException.class);

        assertThatThrownBy(() -> brl.subtract(usd))
                .isInstanceOf(CurrencyMismatchException.class);

        assertThatThrownBy(() -> brl.isLessThan(usd))
                .isInstanceOf(CurrencyMismatchException.class);
    }

    @Test
    @DisplayName("Should correctly check zero, positive, negative and comparisons")
    void shouldCheckComparisons() {
        Money zero = Money.zero("BRL");
        Money pos = Money.from("10.00", "BRL");
        Money neg = pos.negate();

        assertThat(zero.isZero()).isTrue();
        assertThat(pos.isPositive()).isTrue();
        assertThat(neg.isNegative()).isTrue();

        assertThat(zero.isLessThan(pos)).isTrue();
        assertThat(pos.isLessThan(zero)).isFalse();
    }

    @Test
    @DisplayName("Should uphold value object equality")
    void shouldUpholdEquality() {
        Money m1 = Money.from("50.00", "BRL");
        Money m2 = Money.from("50", "BRL");
        Money m3 = Money.from("50.01", "BRL");

        assertThat(m1).isEqualTo(m2);
        assertThat(m1.hashCode()).isEqualTo(m2.hashCode());
        assertThat(m1).isNotEqualTo(m3);
    }
}
