package com.junglegaming.wagering.infrastructure.web.dto;

import io.swagger.v3.oas.annotations.media.Schema;

public record WalletResponse(
        @Schema(example = "0192f291-27dd-7d3f-8071-5f8685deef37")
        String id,
        @Schema(example = "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1")
        String playerId,
        MoneyDto balance,
        @Schema(example = "1")
        long version
) {}
