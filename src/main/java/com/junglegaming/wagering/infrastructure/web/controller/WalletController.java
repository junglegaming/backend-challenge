package com.junglegaming.wagering.infrastructure.web.controller;

import com.junglegaming.wagering.application.usecase.CreateWalletUseCase;
import com.junglegaming.wagering.application.usecase.GetWalletUseCase;
import com.junglegaming.wagering.application.usecase.ReconcileWalletUseCase;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.infrastructure.web.CorrelationIdFilter;
import com.junglegaming.wagering.infrastructure.web.dto.ApiErrorResponse;
import com.junglegaming.wagering.infrastructure.web.dto.CreateWalletRequest;
import com.junglegaming.wagering.infrastructure.web.dto.LedgerEntryResponse;
import com.junglegaming.wagering.infrastructure.web.dto.LedgerPageResponse;
import com.junglegaming.wagering.infrastructure.web.dto.MoneyDto;
import com.junglegaming.wagering.infrastructure.web.dto.ReconciliationResponse;
import com.junglegaming.wagering.infrastructure.web.dto.WalletResponse;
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
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/wallets")
@Tag(name = "Wallets", description = "Wallet management, ledger pagination, and balance reconciliation")
public class WalletController {

    private final CreateWalletUseCase createWalletUseCase;
    private final GetWalletUseCase getWalletUseCase;
    private final ReconcileWalletUseCase reconcileWalletUseCase;

    public WalletController(
            CreateWalletUseCase createWalletUseCase,
            GetWalletUseCase getWalletUseCase,
            ReconcileWalletUseCase reconcileWalletUseCase
    ) {
        this.createWalletUseCase = createWalletUseCase;
        this.getWalletUseCase = getWalletUseCase;
        this.reconcileWalletUseCase = reconcileWalletUseCase;
    }

    @PostMapping
    @Operation(
            summary = "Create a player wallet",
            description = "Opens a new wallet for (playerId, currency). Non-zero initial balance creates an internal OPENING transaction and CREDIT ledger entry.",
            responses = {
                    @ApiResponse(responseCode = "201", description = "Wallet created"),
                    @ApiResponse(responseCode = "400", description = "Invalid payload or money", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class))),
                    @ApiResponse(responseCode = "409", description = "Wallet already exists for player and currency", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<WalletResponse> createWallet(@Valid @RequestBody CreateWalletRequest request) {
        String correlationId = MDC.get(CorrelationIdFilter.MDC_KEY);
        CreateWalletUseCase.Result result = createWalletUseCase.execute(new CreateWalletUseCase.Command(
                request.playerId(),
                request.initialBalance().amount(),
                request.initialBalance().currency(),
                correlationId
        ));

        return ResponseEntity.status(HttpStatus.CREATED).body(new WalletResponse(
                result.id(),
                result.playerId(),
                new MoneyDto(result.amount(), result.currency()),
                result.version()
        ));
    }

    @GetMapping("/{walletId}")
    @Operation(
            summary = "Get wallet details",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Wallet found"),
                    @ApiResponse(responseCode = "404", description = "Wallet not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<WalletResponse> getWallet(@PathVariable String walletId) {
        Wallet wallet = getWalletUseCase.getWallet(walletId);
        return ResponseEntity.ok(new WalletResponse(
                wallet.getId(),
                wallet.getPlayerId(),
                new MoneyDto(wallet.getBalance().getAmount(), wallet.getCurrency()),
                wallet.getVersion()
        ));
    }

    @GetMapping("/{walletId}/ledger")
    @Operation(
            summary = "List wallet ledger entries",
            description = "Cursor-paginated, immutable financial ledger entries for the specified wallet.",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Ledger page retrieved"),
                    @ApiResponse(responseCode = "404", description = "Wallet not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<LedgerPageResponse> getLedger(
            @PathVariable String walletId,
            @Parameter(description = "Opaque pagination cursor") @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "50") int limit
    ) {
        GetWalletUseCase.LedgerPage page = getWalletUseCase.getLedger(walletId, cursor, limit);
        List<LedgerEntryResponse> entries = page.entries().stream()
                .map(LedgerEntryResponse::from)
                .toList();
        return ResponseEntity.ok(new LedgerPageResponse(entries, page.nextCursor()));
    }

    @PostMapping("/{walletId}/reconciliation")
    @Operation(
            summary = "Reconcile wallet balance against ledger",
            description = "Recomputes the balance from all immutable ledger entries and compares with stored wallet balance. Divergences are logged and reported without silent mutation.",
            responses = {
                    @ApiResponse(responseCode = "200", description = "Reconciliation report"),
                    @ApiResponse(responseCode = "404", description = "Wallet not found", content = @Content(schema = @Schema(implementation = ApiErrorResponse.class)))
            }
    )
    public ResponseEntity<ReconciliationResponse> reconcile(@PathVariable String walletId) {
        ReconcileWalletUseCase.Result res = reconcileWalletUseCase.execute(walletId);
        return ResponseEntity.ok(new ReconciliationResponse(
                res.walletId(),
                new MoneyDto(res.storedBalance(), res.currency()),
                new MoneyDto(res.calculatedBalance(), res.currency()),
                new MoneyDto(res.difference(), res.currency()),
                res.consistent(),
                res.checkedEntries()
        ));
    }
}
