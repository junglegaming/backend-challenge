package com.junglegaming.wagering.domain.exception;

public class InvalidMoneyException extends DomainException {
    public InvalidMoneyException(String message) { super(message); }
    public InvalidMoneyException(String message, Throwable cause) { super(message, cause); }
}
