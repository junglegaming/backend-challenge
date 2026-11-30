package com.junglegaming.wagering.domain.exception;

public class IdempotencyConflictException extends DomainException {
    public IdempotencyConflictException(String message) { super(message); }
    public IdempotencyConflictException(String message, Throwable cause) { super(message, cause); }
}