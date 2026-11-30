package com.junglegaming.wagering.domain.exception;

public class InvalidTransactionStateException extends DomainException {
    public InvalidTransactionStateException(String message) { super(message); }
    public InvalidTransactionStateException(String message, Throwable cause) { super(message, cause); }
}
