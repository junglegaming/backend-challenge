package com.junglegaming.wagering.domain.model;

import com.junglegaming.wagering.domain.exception.CurrencyMismatchException;
import com.junglegaming.wagering.domain.exception.InvalidMoneyException;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Currency;
import java.util.Objects;
import java.util.regex.Pattern;

public final class Money {

    private static final int SCALE = 2;
    private static final Pattern DECIMAL_PATTERN = Pattern.compile("^-?\\d+(\\.\\d{1,2})?$");

    private final BigDecimal amount;
    private final String currency;

    private Money(BigDecimal amount, String currency) {
        this.amount = amount;
        this.currency = currency;
    }

    public static Money from(String amount, String currency) {
        if (amount == null || amount.isBlank()) throw new InvalidMoneyException("Amount must not be null or blank");
        if (currency == null || currency.isBlank()) throw new InvalidMoneyException("Currency must not be null or blank");
        if (!DECIMAL_PATTERN.matcher(amount).matches()) throw new InvalidMoneyException("Amount must be a plain decimal string with at most 2 decimal places: " + amount);
        if (amount.contains("e") || amount.contains("E")) throw new InvalidMoneyException("Scientific notation is not allowed: " + amount);

        BigDecimal parsed;
        try {
            parsed = new BigDecimal(amount);
        } catch (NumberFormatException ex) {
            throw new InvalidMoneyException("Amount is not a valid decimal: " + amount, ex);
        }

        if (parsed.signum() < 0) throw new InvalidMoneyException("Amount must not be negative: " + amount);

        BigDecimal scaled = parsed.setScale(SCALE, RoundingMode.UNNECESSARY);
        return new Money(scaled, validateCurrency(currency));
    }

    public static Money rehydrate(String amount, String currency) {
        BigDecimal parsed = new BigDecimal(amount).setScale(SCALE, RoundingMode.UNNECESSARY);
        return new Money(parsed, validateCurrency(currency));
    }

    public static Money zero(String currency) {
        return new Money(BigDecimal.ZERO.setScale(SCALE, RoundingMode.UNNECESSARY), validateCurrency(currency));
    }

    public Money add(Money other) {
        assertSameCurrency(other);
        return new Money(this.amount.add(other.amount), this.currency);
    }

    public Money subtract(Money other) {
        assertSameCurrency(other);
        return new Money(this.amount.subtract(other.amount), this.currency);
    }

    public Money negate() {
        return new Money(this.amount.negate(), this.currency);
    }

    public boolean isZero() { return this.amount.signum() == 0; }
    public boolean isPositive() { return this.amount.signum() > 0; }
    public boolean isNegative() { return this.amount.signum() < 0; }

    public boolean isLessThan(Money other) {
        assertSameCurrency(other);
        return this.amount.compareTo(other.amount) < 0;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof Money other)) return false;
        return this.amount.compareTo(other.amount) == 0 && this.currency.equals(other.currency);
    }

    @Override
    public int hashCode() {
        return Objects.hash(this.amount.stripTrailingZeros(), this.currency);
    }

    public String getAmount() { return this.amount.toPlainString(); }
    public String getCurrency() { return this.currency; }

    @Override
    public String toString() { return this.amount.toPlainString() + " " + this.currency; }

    private void assertSameCurrency(Money other) {
        if (other == null) throw new CurrencyMismatchException("Other money must not be null");
        if (!this.currency.equals(other.currency)) throw new CurrencyMismatchException("Currency mismatch: " + this.currency + " vs " + other.currency);
    }

    private static String validateCurrency(String currency) {
        try {
            Currency.getInstance(currency);
        } catch (IllegalArgumentException ex) {
            throw new InvalidMoneyException("Invalid ISO-4217 currency code: " + currency, ex);
        }
        return currency;
    }
}
