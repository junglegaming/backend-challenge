package com.junglegaming.wagering.infrastructure.web.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotBlank;

public record MoneyDto(
        @Schema(description = "Decimal string with exact scale 2", example = "25.00")
        @NotBlank(message = "amount is required")
        String amount,

        @Schema(description = "ISO-4217 currency code", example = "BRL")
        @NotBlank(message = "currency is required")
        String currency
) {}
