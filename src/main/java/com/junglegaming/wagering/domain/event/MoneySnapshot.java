package com.junglegaming.wagering.domain.event;

import com.junglegaming.wagering.domain.model.Money;

/**
 * Serializable representation of Money for integration events.
 */
public record MoneySnapshot(String amount, String currency) {
    public static MoneySnapshot from(Money money) {
        return new MoneySnapshot(money.getAmount(), money.getCurrency());
    }
}
