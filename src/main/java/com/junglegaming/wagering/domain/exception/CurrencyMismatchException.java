package com.junglegaming.wagering.domain.exception;

public class CurrencyMismatchException extends DomainException {
    public CurrencyMismatchException(String message) { super(message); }
    public CurrencyMismatchException(String message, Throwable cause) { super(message, cause); }
}
