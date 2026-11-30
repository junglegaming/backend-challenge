package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.application.service.OutboxEventEnqueuer;
import com.junglegaming.wagering.application.service.PayloadHasher;
import com.junglegaming.wagering.domain.event.WagerTransactionProcessedEvent;
import com.junglegaming.wagering.domain.event.WalletBalanceChangedEvent;
import com.junglegaming.wagering.domain.exception.WalletAlreadyExistsException;
import com.junglegaming.wagering.domain.model.Money;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.WagerTransactionKind;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.WagerTransactionJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletLedgerEntryJpaRepository;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;

@Service
public class CreateWalletUseCase {

    private final WalletJpaRepository walletRepository;
    private final WagerTransactionJpaRepository transactionRepository;
    private final WalletLedgerEntryJpaRepository ledgerRepository;
    private final OutboxEventEnqueuer outboxEnqueuer;
    private final PayloadHasher payloadHasher;

    public CreateWalletUseCase(
            WalletJpaRepository walletRepository,
            WagerTransactionJpaRepository transactionRepository,
            WalletLedgerEntryJpaRepository ledgerRepository,
            OutboxEventEnqueuer outboxEnqueuer,
            PayloadHasher payloadHasher
    ) {
        this.walletRepository = walletRepository;
        this.transactionRepository = transactionRepository;
        this.ledgerRepository = ledgerRepository;
        this.outboxEnqueuer = outboxEnqueuer;
        this.payloadHasher = payloadHasher;
    }

    public record Command(String playerId, String amount, String currency, String correlationId) {}

    public record Result(String id, String playerId, String amount, String currency, long version) {}

    @Transactional
    public Result execute(Command cmd) {
        Money initialBalance = Money.from(cmd.amount(), cmd.currency());

        if (walletRepository.findByPlayerIdAndCurrency(cmd.playerId(), initialBalance.getCurrency()).isPresent()) {
            throw new WalletAlreadyExistsException(
                    "Wallet already exists for player " + cmd.playerId() + " and currency " + initialBalance.getCurrency()
            );
        }

        Instant now = Instant.now();
        String walletId = UUID.randomUUID().toString();
        Wallet wallet = Wallet.open(walletId, cmd.playerId(), initialBalance, now);

        try {
            walletRepository.saveAndFlush(DomainPersistenceMapper.toEntity(wallet));
        } catch (DataIntegrityViolationException ex) {
            throw new WalletAlreadyExistsException(
                    "Wallet already exists for player " + cmd.playerId() + " and currency " + initialBalance.getCurrency(),
                    ex
            );
        }

        if (initialBalance.isPositive()) {
            String txId = UUID.randomUUID().toString();
            String extId = "OPENING:" + walletId;
            String hash = payloadHasher.hash(Map.of(
                    "walletId", walletId,
                    "playerId", cmd.playerId(),
                    "amount", initialBalance.getAmount(),
                    "currency", initialBalance.getCurrency(),
                    "kind", "OPENING"
            ));

            WagerTransaction openingTx = WagerTransaction.create(
                    txId,
                    "INTERNAL",
                    extId,
                    extId,
                    hash,
                    walletId,
                    cmd.playerId(),
                    "OPENING",
                    "OPENING",
                    WagerTransactionKind.OPENING,
                    initialBalance,
                    null,
                    now
            );
            openingTx.markProcessed(null, now);

            transactionRepository.save(DomainPersistenceMapper.toEntity(
                    openingTx,
                    new BigDecimal(initialBalance.getAmount()),
                    0,
                    null
            ));

            WalletLedgerEntry openingEntry = wallet.createOpeningLedgerEntry(txId, UUID.randomUUID().toString());
            ledgerRepository.save(DomainPersistenceMapper.toEntity(openingEntry));

            String corrId = cmd.correlationId() != null ? cmd.correlationId() : txId;
            outboxEnqueuer.enqueue(WalletBalanceChangedEvent.from(
                    UUID.randomUUID().toString(), wallet, openingEntry, corrId, txId
            ));
            outboxEnqueuer.enqueue(WagerTransactionProcessedEvent.from(
                    UUID.randomUUID().toString(), openingTx, corrId, txId
            ));
        }

        return new Result(
                wallet.getId(),
                wallet.getPlayerId(),
                wallet.getBalance().getAmount(),
                wallet.getCurrency(),
                wallet.getVersion()
        );
    }
}
