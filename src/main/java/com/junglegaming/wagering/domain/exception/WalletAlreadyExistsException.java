package com.junglegaming.wagering.domain.exception;

public class WalletAlreadyExistsException extends DomainException {
    public WalletAlreadyExistsException(String message) { super(message); }
    public WalletAlreadyExistsException(String message, Throwable cause) { super(message, cause); }
}
