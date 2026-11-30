package com.junglegaming.wagering.infrastructure.web.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.junglegaming.wagering.domain.model.FailureCode;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;

@JsonInclude(JsonInclude.Include.NON_NULL)
public record SubmitTransactionResponse(
        String transactionId,
        WagerTransactionStatus status,
        MoneyDto balance,
        FailureCode failureCode,
        boolean idempotentReplay
) {}
