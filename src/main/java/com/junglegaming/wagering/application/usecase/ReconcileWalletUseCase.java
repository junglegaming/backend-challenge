package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.application.service.WageringMetrics;
import com.junglegaming.wagering.domain.exception.ResourceNotFoundException;
import com.junglegaming.wagering.domain.model.LedgerDirection;
import com.junglegaming.wagering.domain.model.Money;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletLedgerEntryJpaRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

@Service
public class ReconcileWalletUseCase {

    private static final Logger log = LoggerFactory.getLogger(ReconcileWalletUseCase.class);

    private final WalletJpaRepository walletRepository;
    private final WalletLedgerEntryJpaRepository ledgerRepository;
    private final WageringMetrics metrics;

    public ReconcileWalletUseCase(
            WalletJpaRepository walletRepository,
            WalletLedgerEntryJpaRepository ledgerRepository,
            WageringMetrics metrics
    ) {
        this.walletRepository = walletRepository;
        this.ledgerRepository = ledgerRepository;
        this.metrics = metrics;
    }

    public record Result(
            String walletId,
            String currency,
            String storedBalance,
            String calculatedBalance,
            String difference,
            boolean consistent,
            int checkedEntries
    ) {}

    @Transactional(readOnly = true)
    public Result execute(String walletId) {
        Wallet wallet = walletRepository.findById(walletId)
                .map(DomainPersistenceMapper::toDomain)
                .orElseThrow(() -> new ResourceNotFoundException("Wallet not found: " + walletId));

        List<WalletLedgerEntry> entries = ledgerRepository.findAllByWalletIdOrderByCreatedAtAscIdAsc(walletId)
                .stream()
                .map(DomainPersistenceMapper::toDomain)
                .toList();

        Money calculated = Money.zero(wallet.getCurrency());
        for (WalletLedgerEntry entry : entries) {
            if (entry.getDirection() == LedgerDirection.CREDIT) {
                calculated = calculated.add(entry.getMoney());
            } else {
                calculated = calculated.subtract(entry.getMoney());
            }
        }

        Money stored = wallet.getBalance();
        Money difference = stored.subtract(calculated);
        boolean consistent = stored.equals(calculated);

        if (!consistent) {
            log.error("Balance divergence detected during reconciliation: walletId={}, storedBalance={}, calculatedBalance={}, difference={}",
                    walletId, stored, calculated, difference);
            metrics.recordReconciliationDivergence(walletId);
        }

        return new Result(
                wallet.getId(),
                wallet.getCurrency(),
                stored.getAmount(),
                calculated.getAmount(),
                difference.getAmount(),
                consistent,
                entries.size()
        );
    }
}
