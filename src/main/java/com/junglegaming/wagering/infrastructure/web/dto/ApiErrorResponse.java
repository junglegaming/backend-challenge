package com.junglegaming.wagering.infrastructure.web.dto;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.time.Instant;
import java.util.List;

@JsonInclude(JsonInclude.Include.NON_NULL)
public record ApiErrorResponse(
        String code,
        String message,
        Instant timestamp,
        List<String> details
) {
    public ApiErrorResponse(String code, String message) {
        this(code, message, Instant.now(), null);
    }

    public ApiErrorResponse(String code, String message, List<String> details) {
        this(code, message, Instant.now(), details);
    }
}
