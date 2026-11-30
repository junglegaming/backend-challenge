-- V1: Initial schema for Distributed Wagering Processor
-- Enforces financial invariants, immutability, uniqueness, and concurrency guarantees at DB level.

CREATE TABLE wallets (
    id          VARCHAR(64) PRIMARY KEY,
    player_id   VARCHAR(64) NOT NULL,
    currency    VARCHAR(3) NOT NULL,
    balance     NUMERIC(19, 2) NOT NULL,
    version     BIGINT NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL,

    CONSTRAINT uq_wallets_player_currency UNIQUE (player_id, currency),
    CONSTRAINT chk_wallets_balance_non_negative CHECK (balance >= 0),
    CONSTRAINT chk_wallets_version_positive CHECK (version >= 1)
);

CREATE TABLE wager_transactions (
    id                                  VARCHAR(64) PRIMARY KEY,
    provider_id                         VARCHAR(64) NOT NULL,
    external_transaction_id             VARCHAR(128) NOT NULL,
    idempotency_key                     VARCHAR(255) NOT NULL,
    payload_hash                        VARCHAR(64) NOT NULL,
    wallet_id                           VARCHAR(64) NOT NULL REFERENCES wallets(id),
    player_id                           VARCHAR(64) NOT NULL,
    round_id                            VARCHAR(128) NOT NULL,
    game_id                             VARCHAR(128) NOT NULL,
    kind                                VARCHAR(20) NOT NULL,
    amount                              NUMERIC(19, 2) NOT NULL,
    currency                            VARCHAR(3) NOT NULL,
    reference_external_transaction_id   VARCHAR(128),
    reference_transaction_id            VARCHAR(64) REFERENCES wager_transactions(id),
    status                              VARCHAR(32) NOT NULL,
    failure_code                        VARCHAR(64),
    balance_after                       NUMERIC(19, 2),
    retry_count                         INT NOT NULL DEFAULT 0,
    next_retry_at                       TIMESTAMPTZ,
    created_at                          TIMESTAMPTZ NOT NULL,
    processed_at                        TIMESTAMPTZ,

    CONSTRAINT uq_wager_tx_idempotency_key UNIQUE (idempotency_key),
    CONSTRAINT uq_wager_tx_provider_ext_id UNIQUE (provider_id, external_transaction_id),
    CONSTRAINT chk_wager_tx_amount_non_negative CHECK (amount >= 0),
    CONSTRAINT chk_wager_tx_kind CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
    CONSTRAINT chk_wager_tx_status CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'))
);

CREATE INDEX idx_wager_tx_wallet_id ON wager_transactions (wallet_id);
CREATE INDEX idx_wager_tx_pending_ref ON wager_transactions (status, next_retry_at) WHERE status = 'PENDING_REFERENCE';
CREATE INDEX idx_wager_tx_reference ON wager_transactions (reference_transaction_id, kind, status);

CREATE TABLE wallet_ledger_entries (
    id              VARCHAR(64) PRIMARY KEY,
    wallet_id       VARCHAR(64) NOT NULL REFERENCES wallets(id),
    transaction_id  VARCHAR(64) NOT NULL REFERENCES wager_transactions(id),
    direction       VARCHAR(10) NOT NULL,
    amount          NUMERIC(19, 2) NOT NULL,
    currency        VARCHAR(3) NOT NULL,
    balance_before  NUMERIC(19, 2) NOT NULL,
    balance_after   NUMERIC(19, 2) NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,

    CONSTRAINT uq_ledger_tx_wallet UNIQUE (transaction_id, wallet_id),
    CONSTRAINT chk_ledger_direction CHECK (direction IN ('DEBIT', 'CREDIT')),
    CONSTRAINT chk_ledger_amount_positive CHECK (amount > 0),
    CONSTRAINT chk_ledger_balance_before_non_neg CHECK (balance_before >= 0),
    CONSTRAINT chk_ledger_balance_after_non_neg CHECK (balance_after >= 0),
    CONSTRAINT chk_ledger_arithmetic CHECK (
        (direction = 'CREDIT' AND balance_before + amount = balance_after)
        OR
        (direction = 'DEBIT' AND balance_before - amount = balance_after)
    )
);

CREATE INDEX idx_ledger_wallet_created_id ON wallet_ledger_entries (wallet_id, created_at ASC, id ASC);

-- Enforce strict immutability (append-only) of the ledger at the database engine level
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'wallet_ledger_entries is append-only and immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_prevent_ledger_update_delete
BEFORE UPDATE OR DELETE ON wallet_ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TABLE inbox_messages (
    consumer_name   VARCHAR(64) NOT NULL,
    message_id      VARCHAR(128) NOT NULL,
    payload_hash    VARCHAR(64) NOT NULL,
    received_at     TIMESTAMPTZ NOT NULL,
    processed_at    TIMESTAMPTZ,

    PRIMARY KEY (consumer_name, message_id)
);

CREATE TABLE outbox_messages (
    id              VARCHAR(64) PRIMARY KEY,
    aggregate_id    VARCHAR(64) NOT NULL,
    event_type      VARCHAR(128) NOT NULL,
    payload         JSONB NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL,
    attempts        INT NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at    TIMESTAMPTZ
);

CREATE INDEX idx_outbox_pending ON outbox_messages (next_attempt_at ASC) WHERE published_at IS NULL;
