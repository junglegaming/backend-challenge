package com.junglegaming.wagering.domain.model;

public enum WagerTransactionKind {
    OPENING,   // Interno: crédito de abertura da wallet
    BET,
    WIN,
    LOSS,
    REFUND,
    ROLLBACK;

    public boolean affectsBalance() {
        return this != LOSS;
    }

    public boolean requiresReference() {
        return this == REFUND || this == ROLLBACK;
    }
}
