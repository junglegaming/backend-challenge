package com.junglegaming.wagering.domain.exception;

public class ResourceNotFoundException extends DomainException {
    public ResourceNotFoundException(String message) { super(message); }
    public ResourceNotFoundException(String message, Throwable cause) { super(message, cause); }
}
