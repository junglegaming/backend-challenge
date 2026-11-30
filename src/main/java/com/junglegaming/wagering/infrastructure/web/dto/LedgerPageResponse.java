package com.junglegaming.wagering.infrastructure.web.dto;

import java.util.List;

public record LedgerPageResponse(
        List<LedgerEntryResponse> entries,
        String nextCursor
) {}
