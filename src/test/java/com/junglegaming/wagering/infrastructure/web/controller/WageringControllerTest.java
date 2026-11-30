package com.junglegaming.wagering.infrastructure.web.controller;

import com.junglegaming.wagering.application.usecase.GetWalletUseCase;
import com.junglegaming.wagering.application.usecase.ProcessWagerTransactionUseCase;
import com.junglegaming.wagering.domain.exception.IdempotencyConflictException;
import com.junglegaming.wagering.domain.model.FailureCode;
import com.junglegaming.wagering.domain.model.WagerTransactionStatus;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(WageringController.class)
class WageringControllerTest {

    @Autowired
    private MockMvc mockMvc;

    @MockitoBean
    private ProcessWagerTransactionUseCase processWagerTransactionUseCase;

    @MockitoBean
    private GetWalletUseCase getWalletUseCase;

    private static final String VALID_BODY = """
            {
              "providerId": "provider-a",
              "externalTransactionId": "tx-1",
              "playerId": "player-1",
              "walletId": "wallet-1",
              "roundId": "round-1",
              "gameId": "fortune-chimp",
              "kind": "BET",
              "money": { "amount": "25.00", "currency": "BRL" }
            }
            """;

    @Test
    @DisplayName("Should return 200 OK when transaction is PROCESSED")
    void shouldReturn200WhenProcessed() throws Exception {
        when(processWagerTransactionUseCase.execute(any()))
                .thenReturn(new ProcessWagerTransactionUseCase.Result(
                        "tx-uuid-1", WagerTransactionStatus.PROCESSED, "75.00", "BRL", null, false
                ));

        mockMvc.perform(post("/wagering/transactions")
                        .header("Idempotency-Key", "provider-a:tx-1")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(VALID_BODY))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.transactionId").value("tx-uuid-1"))
                .andExpect(jsonPath("$.status").value("PROCESSED"))
                .andExpect(jsonPath("$.balance.amount").value("75.00"))
                .andExpect(jsonPath("$.idempotentReplay").value(false));
    }

    @Test
    @DisplayName("Should return 202 Accepted when transaction is PENDING_REFERENCE")
    void shouldReturn202WhenPendingReference() throws Exception {
        when(processWagerTransactionUseCase.execute(any()))
                .thenReturn(new ProcessWagerTransactionUseCase.Result(
                        "tx-uuid-2", WagerTransactionStatus.PENDING_REFERENCE, "100.00", "BRL", null, false
                ));

        mockMvc.perform(post("/wagering/transactions")
                        .header("Idempotency-Key", "provider-a:tx-2")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(VALID_BODY))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.status").value("PENDING_REFERENCE"));
    }

    @Test
    @DisplayName("Should return 422 Unprocessable Entity when transaction is REJECTED")
    void shouldReturn422WhenRejected() throws Exception {
        when(processWagerTransactionUseCase.execute(any()))
                .thenReturn(new ProcessWagerTransactionUseCase.Result(
                        "tx-uuid-3", WagerTransactionStatus.REJECTED, "10.00", "BRL", FailureCode.INSUFFICIENT_FUNDS, false
                ));

        mockMvc.perform(post("/wagering/transactions")
                        .header("Idempotency-Key", "provider-a:tx-3")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(VALID_BODY))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.status").value("REJECTED"))
                .andExpect(jsonPath("$.failureCode").value("INSUFFICIENT_FUNDS"));
    }

    @Test
    @DisplayName("Should return 409 Conflict on IdempotencyConflictException")
    void shouldReturn409OnIdempotencyConflict() throws Exception {
        when(processWagerTransactionUseCase.execute(any()))
                .thenThrow(new IdempotencyConflictException("Payload mismatch"));

        mockMvc.perform(post("/wagering/transactions")
                        .header("Idempotency-Key", "provider-a:tx-1")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(VALID_BODY))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("IDEMPOTENCY_CONFLICT"));
    }

    @Test
    @DisplayName("Should return 400 Bad Request when Idempotency-Key header is missing")
    void shouldReturn400WhenIdempotencyKeyMissing() throws Exception {
        mockMvc.perform(post("/wagering/transactions")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(VALID_BODY))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_PAYLOAD"));
    }
}
