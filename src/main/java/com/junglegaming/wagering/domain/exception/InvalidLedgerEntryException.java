package com.junglegaming.wagering.domain.exception;

public class InvalidLedgerEntryException extends DomainException {
    public InvalidLedgerEntryException(String message) { super(message); }
    public InvalidLedgerEntryException(String message, Throwable cause) { super(message, cause); }
}