package com.junglegaming.wagering.domain.exception;

public class TransactionRejectedException extends DomainException {
    public TransactionRejectedException(String message) { super(message); }
    public TransactionRejectedException(String message, Throwable cause) { super(message, cause); }
}