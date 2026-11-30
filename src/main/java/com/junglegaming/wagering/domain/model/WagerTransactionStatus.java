package com.junglegaming.wagering.domain.model;

public enum WagerTransactionStatus {
    PENDING,            // Aceita, ainda não aplicada
    PENDING_REFERENCE,  // Aguardando a transação referenciada
    PROCESSED,          // Aplicada (terminal)
    REJECTED,           // Violação de regra de negócio (terminal)
    FAILED;             // Erro permanente de infraestrutura (terminal, auditável)

    public boolean isTerminal() {
        return this == PROCESSED || this == REJECTED || this == FAILED;
    }
}
