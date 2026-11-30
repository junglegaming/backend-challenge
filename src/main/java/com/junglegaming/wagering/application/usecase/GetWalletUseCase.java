package com.junglegaming.wagering.application.usecase;

import com.junglegaming.wagering.domain.exception.ResourceNotFoundException;
import com.junglegaming.wagering.domain.model.WagerTransaction;
import com.junglegaming.wagering.domain.model.Wallet;
import com.junglegaming.wagering.domain.model.WalletLedgerEntry;
import com.junglegaming.wagering.infrastructure.persistence.entity.WagerTransactionJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.entity.WalletLedgerEntryJpaEntity;
import com.junglegaming.wagering.infrastructure.persistence.mapper.DomainPersistenceMapper;
import com.junglegaming.wagering.infrastructure.persistence.repository.WagerTransactionJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletJpaRepository;
import com.junglegaming.wagering.infrastructure.persistence.repository.WalletLedgerEntryJpaRepository;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.List;

@Service
public class GetWalletUseCase {

    private final WalletJpaRepository walletRepository;
    private final WalletLedgerEntryJpaRepository ledgerRepository;
    private final WagerTransactionJpaRepository transactionRepository;

    public GetWalletUseCase(
            WalletJpaRepository walletRepository,
            WalletLedgerEntryJpaRepository ledgerRepository,
            WagerTransactionJpaRepository transactionRepository
    ) {
        this.walletRepository = walletRepository;
        this.ledgerRepository = ledgerRepository;
        this.transactionRepository = transactionRepository;
    }

    public record LedgerPage(List<WalletLedgerEntry> entries, String nextCursor) {}

    @Transactional(readOnly = true)
    public Wallet getWallet(String walletId) {
        return walletRepository.findById(walletId)
                .map(DomainPersistenceMapper::toDomain)
                .orElseThrow(() -> new ResourceNotFoundException("Wallet not found: " + walletId));
    }

    @Transactional(readOnly = true)
    public LedgerPage getLedger(String walletId, String cursor, int limit) {
        if (!walletRepository.existsById(walletId)) {
            throw new ResourceNotFoundException("Wallet not found: " + walletId);
        }

        int safeLimit = Math.min(Math.max(limit, 1), 100);
        PageRequest pageRequest = PageRequest.of(0, safeLimit + 1);

        List<WalletLedgerEntryJpaEntity> rows;
        if (cursor == null || cursor.isBlank()) {
            rows = ledgerRepository.findByWalletIdOrderByCreatedAtAscIdAsc(walletId, pageRequest);
        } else {
            DecodedCursor decoded = decodeCursor(cursor);
            rows = ledgerRepository.findAfterCursor(walletId, decoded.createdAt(), decoded.id(), pageRequest);
        }

        boolean hasMore = rows.size() > safeLimit;
        List<WalletLedgerEntryJpaEntity> pageRows = hasMore ? rows.subList(0, safeLimit) : rows;
        List<WalletLedgerEntry> entries = pageRows.stream()
                .map(DomainPersistenceMapper::toDomain)
                .toList();

        String nextCursor = null;
        if (hasMore && !entries.isEmpty()) {
            WalletLedgerEntry last = entries.getLast();
            nextCursor = encodeCursor(last.getCreatedAt(), last.getId());
        }

        return new LedgerPage(entries, nextCursor);
    }

    @Transactional(readOnly = true)
    public WagerTransaction getTransaction(String transactionId) {
        return transactionRepository.findById(transactionId)
                .map(DomainPersistenceMapper::toDomain)
                .orElseThrow(() -> new ResourceNotFoundException("Transaction not found: " + transactionId));
    }

    @Transactional(readOnly = true)
    public WagerTransaction getTransactionByExternalId(String providerId, String externalTransactionId) {
        return transactionRepository.findByProviderIdAndExternalTransactionId(providerId, externalTransactionId)
                .map(DomainPersistenceMapper::toDomain)
                .orElseThrow(() -> new ResourceNotFoundException(
                        "Transaction not found for provider=" + providerId + ", externalTransactionId=" + externalTransactionId
                ));
    }

    private record DecodedCursor(Instant createdAt, String id) {}

    private static String encodeCursor(Instant createdAt, String id) {
        String raw = createdAt.toString() + "|" + id;
        return Base64.getUrlEncoder().withoutPadding().encodeToString(raw.getBytes(StandardCharsets.UTF_8));
    }

    private static DecodedCursor decodeCursor(String cursor) {
        try {
            String raw = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
            int sep = raw.indexOf('|');
            if (sep <= 0) {
                throw new IllegalArgumentException("Invalid cursor format");
            }
            return new DecodedCursor(Instant.parse(raw.substring(0, sep)), raw.substring(sep + 1));
        } catch (Exception e) {
            throw new IllegalArgumentException("Invalid pagination cursor", e);
        }
    }
}
