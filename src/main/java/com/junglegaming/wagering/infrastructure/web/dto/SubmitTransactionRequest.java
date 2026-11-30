package com.junglegaming.wagering.infrastructure.web.dto;

import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;

public record SubmitTransactionRequest(
        @Schema(example = "provider-a")
        @NotBlank(message = "providerId is required")
        String providerId,

        @Schema(example = "transaction-123")
        @NotBlank(message = "externalTransactionId is required")
        String externalTransactionId,

        @Schema(example = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1")
        @NotBlank(message = "playerId is required")
        String playerId,

        @Schema(example = "0192f291-27dd-7d3f-8071-5f8685deef37")
        @NotBlank(message = "walletId is required")
        String walletId,

        @Schema(example = "round-987")
        @NotBlank(message = "roundId is required")
        String roundId,

        @Schema(example = "fortune-chimp")
        @NotBlank(message = "gameId is required")
        String gameId,

        @Schema(example = "BET")
        @NotNull(message = "kind is required")
        WagerTransactionKind kind,

        @NotNull(message = "money is required")
        @Valid
        MoneyDto money,

        @Schema(description = "Required for REFUND and ROLLBACK; optional for WIN", example = "transaction-122")
        String referenceExternalTransactionId
) {}
