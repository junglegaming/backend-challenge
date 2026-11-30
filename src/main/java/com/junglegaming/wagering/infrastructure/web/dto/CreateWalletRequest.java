package com.junglegaming.wagering.infrastructure.web.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;

public record CreateWalletRequest(
        @Schema(description = "Unique identifier of the player", example = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1")
        @NotBlank(message = "playerId is required")
        String playerId,

        @Schema(description = "Initial balance for the wallet")
        @NotNull(message = "initialBalance is required")
        @Valid
        MoneyDto initialBalance
) {}
