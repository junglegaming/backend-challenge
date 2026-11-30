package com.junglegaming.wagering.infrastructure.web.controller;

import com.junglegaming.wagering.application.usecase.GetWalletUseCase;
import com.junglegaming.wagering.application.usecase.ProcessWagerTransactionUseCase;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.infrastructure.web.CorrelationIdFilter;
import com.junglegaming.wagering.infrastructure.web.dto.ApiErrorResponse;
import com.junglegaming.wagering.infrastructure.web.dto.MoneyDto;
import com.junglegaming.wagering.infrastructure.web.dto.SubmitTransactionRequest;
import com.junglegaming.wagering.infrastructure.web.dto.SubmitTransactionResponse;
import com.junglegaming.wagering.infrastructure.web.dto.TransactionDetailsResponse;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import org.slf4j.MDC;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Tag(name = "Wagering Transactions", description = "Idempotent submission and querying of wagering operations")
public class WageringController {

    private final ProcessWagerTransactionUseCase processWagerTransactionUseCase;
    private final GetWalletUseCase getWalletUseCase;

    public WageringController(
            ProcessWagerTransactionUseCase processWagerTransactionUseCase,
            GetWalletUseCase getWalletUseCase
    ) {
        this.processWagerTransactionUseCase = processWagerTransactionUseCase;
        this.getWalletUseCase = getWalletUseCase;
    }

    @PostMapping("/wagering/transactions")
    @Operation(
            summary = "Submit a wagering transaction",
            description = "Processes BET, WIN, LOSS, REFUND, or ROLLBACK idempotently using the required Idempotency-Key header.",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Transaction processed (or idempotent replay)"),
                    @ApiResponse(responseCode = "202", description = "Accepted with pending reference (out-of-order REFUND/ROLLBACK)"),
                    @ApiResponse(responseCode = "400", description = "Invalid payload or missing Idempotency-Key", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class))),
                    @ApiResponse(responseCode = "404", description = "Wallet not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class))),
                    @ApiResponse(responseCode = "409", description = "Idempotency-Key conflict with different payload", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class))),
                    @ApiResponse(responseCode = "422", description = "Rejected due to business rule violation (e.g. INSUFFICIENT_FUNDS)"),
                    @ApiResponse(responseCode = "503", description = "Transient infrastructure error", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<SubmitTransactionResponse> submitTransaction(
            @Parameter(description = "Required idempotency key (recommended: {providerId}:{externalTransactionId})", required = true)
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody SubmitTransactionRequest request
    ) {
        if (idempotencyKey.isBlank()) {
            throw new IllegalArgumentException("Idempotency-Key header must not be blank");
        }

        String correlationId = MDC.get(CorrelationIdFilter.MDC_KEY);
        ProcessWagerTransactionUseCase.Result result = processWagerTransactionUseCase.execute(
                new ProcessWagerTransactionUseCase.Command(
                        request.providerId(),
                        request.externalTransactionId(),
                        idempotencyKey,
                        request.playerId(),
                        request.walletId(),
                        request.roundId(),
                        request.gameId(),
                        request.kind(),
                        request.money().amount(),
                        request.money().currency(),
                        request.referenceExternalTransactionId(),
                        correlationId,
                        correlationId,
                        "HTTP"
                )
        );

        MoneyDto balanceDto = result.balanceAmount() != null
                ? new MoneyDto(result.balanceAmount(), result.balanceCurrency())
                : null;

        SubmitTransactionResponse body = new SubmitTransactionResponse(
                result.transactionId(),
                result.status(),
                balanceDto,
                result.failureCode(),
                result.idempotentReplay()
        );

        HttpStatus httpStatus = switch (result.status()) {
            case PROCESSED -> HttpStatus.OK;
            case PENDING_REFERENCE, PENDING -> HttpStatus.ACCEPTED;
            case REJECTED -> HttpStatus.UNPROCESSABLE_ENTITY;
            case FAILED -> HttpStatus.INTERNAL_SERVER_ERROR;
        };

        return ResponseEntity.status(httpStatus).body(body);
    }

    @GetMapping("/wagering/transactions/{transactionId}")
    @Operation(
            summary = "Get transaction by internal ID",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Transaction found"),
                    @ApiResponse(responseCode = "404", description = "Transaction not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<TransactionDetailsResponse> getTransaction(@PathVariable String transactionId) {
        WagerTransaction tx = getWalletUseCase.getTransaction(transactionId);
        return ResponseEntity.ok(TransactionDetailsResponse.from(tx));
    }

    @GetMapping("/providers/{providerId}/wagering/transactions/{externalTransactionId}")
    @Operation(
            summary = "Get transaction by provider and external transaction ID",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Transaction found"),
                    @ApiResponse(responseCode = "404", description = "Transaction not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<TransactionDetailsResponse> getTransactionByExternalId(
            @PathVariable String providerId,
            @PathVariable String externalTransactionId
    ) {
        WagerTransaction tx = getWalletUseCase.getTransactionByExternalId(providerId, externalTransactionId);
        return ResponseEntity.ok(TransactionDetailsResponse.from(tx));
    }
}
