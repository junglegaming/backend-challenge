import { Migration } from '@mikro-orm/migrations';

/**
 * Tables, keys, checks and indexes. Everything the domain promises about
 * uniqueness, non-negativity and well-formedness is repeated here, so a bug
 * in application code (or a manual UPDATE) cannot break it.
 *
 * Money: NUMERIC(20, 2) holds exact decimals (18 integer digits); the driver
 * returns it as a string and it is parsed straight into the bigint-based
 * Money. Amount and currency live in separate columns.
 */
export class Migration20260801000000_InitialSchema extends Migration {
  override up(): void {
    this.addSql(`
      create table wallets (
        id          uuid           primary key,
        player_id   uuid           not null,
        currency    text           not null,
        balance     numeric(20, 2) not null,
        version     bigint         not null,
        created_at  timestamptz    not null,
        updated_at  timestamptz    not null,
        constraint wallets_player_currency_uq   unique (player_id, currency),
        constraint wallets_id_currency_uq       unique (id, currency),
        constraint wallets_balance_non_negative check (balance >= 0),
        constraint wallets_version_positive     check (version >= 1),
        constraint wallets_currency_iso4217     check (currency ~ '^[A-Z]{3}$')
      );
    `);

    this.addSql(`
      create table wager_transactions (
        id                                uuid           primary key,
        provider_id                       text           not null,
        external_transaction_id           text           not null,
        idempotency_key                   text           not null,
        payload_hash                      text           not null,
        wallet_id                         uuid           not null references wallets (id),
        player_id                         uuid           not null,
        round_id                          text           not null,
        game_id                           text           not null,
        kind                              text           not null,
        amount                            numeric(20, 2) not null,
        currency                          text           not null,
        reference_external_transaction_id text,
        reference_transaction_id          uuid           references wager_transactions (id),
        status                            text           not null,
        failure_code                      text,
        balance_after                     numeric(20, 2),
        balance_after_currency            text,
        reference_attempts                integer        not null default 0,
        next_reference_attempt_at         timestamptz,
        correlation_id                    text           not null,
        source                            text           not null,
        created_at                        timestamptz    not null,
        updated_at                        timestamptz    not null,
        processed_at                      timestamptz,
        constraint wager_transactions_idempotency_key_uq unique (provider_id, idempotency_key),
        constraint wager_transactions_external_id_uq     unique (provider_id, external_transaction_id),
        constraint wager_transactions_kind_valid
          check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        constraint wager_transactions_status_valid
          check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        constraint wager_transactions_source_valid
          check (source in ('http', 'sqs', 'internal')),
        constraint wager_transactions_amount_valid
          check (amount >= 0 and (kind = 'LOSS' or amount > 0)),
        constraint wager_transactions_currency_iso4217
          check (currency ~ '^[A-Z]{3}$'),
        constraint wager_transactions_payload_hash_sha256
          check (payload_hash ~ '^[0-9a-f]{64}$'),
        constraint wager_transactions_reference_required
          check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null),
        constraint wager_transactions_reference_forbidden
          check (kind not in ('OPENING', 'BET') or reference_external_transaction_id is null),
        constraint wager_transactions_failure_code_iff_failed
          check ((status in ('REJECTED', 'FAILED')) = (failure_code is not null)),
        constraint wager_transactions_processed_at_iff_processed
          check ((status = 'PROCESSED') = (processed_at is not null)),
        constraint wager_transactions_schedule_iff_pending_reference
          check ((status = 'PENDING_REFERENCE') = (next_reference_attempt_at is not null)),
        constraint wager_transactions_reference_resolved_when_processed
          check (status <> 'PROCESSED'
                 or (reference_external_transaction_id is null) = (reference_transaction_id is null)),
        constraint wager_transactions_balance_after_non_negative
          check (balance_after is null or balance_after >= 0),
        constraint wager_transactions_balance_after_has_currency
          check ((balance_after is null) = (balance_after_currency is null)),
        constraint wager_transactions_reference_attempts_non_negative
          check (reference_attempts >= 0)
      );
    `);

    // A transaction is reversed at most once, whichever reversal kind comes first.
    this.addSql(`
      create unique index wager_transactions_single_reversal_uq
        on wager_transactions (reference_transaction_id)
        where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK');
    `);
    // Reference worker: due retries, and dependents waiting on a given reference.
    this.addSql(`
      create index wager_transactions_pending_reference_due_idx
        on wager_transactions (next_reference_attempt_at)
        where status = 'PENDING_REFERENCE';
    `);
    this.addSql(`
      create index wager_transactions_pending_reference_target_idx
        on wager_transactions (provider_id, reference_external_transaction_id)
        where status = 'PENDING_REFERENCE';
    `);
    this.addSql(`create index wager_transactions_wallet_idx on wager_transactions (wallet_id, created_at);`);

    this.addSql(`
      create table wallet_ledger_entries (
        id              uuid           primary key,
        wallet_id       uuid           not null,
        currency        text           not null,
        transaction_id  uuid           not null
          references wager_transactions (id) deferrable initially deferred,
        direction       text           not null,
        amount          numeric(20, 2) not null,
        balance_before  numeric(20, 2) not null,
        balance_after   numeric(20, 2) not null,
        wallet_version  bigint         not null,
        created_at      timestamptz    not null,
        constraint wallet_ledger_entries_wallet_currency_fk
          foreign key (wallet_id, currency) references wallets (id, currency),
        constraint wallet_ledger_entries_wallet_version_uq unique (wallet_id, wallet_version),
        constraint wallet_ledger_entries_transaction_wallet_uq unique (transaction_id, wallet_id),
        constraint wallet_ledger_entries_direction_valid check (direction in ('DEBIT', 'CREDIT')),
        constraint wallet_ledger_entries_amount_positive check (amount > 0),
        constraint wallet_ledger_entries_balances_non_negative check (balance_before >= 0 and balance_after >= 0),
        constraint wallet_ledger_entries_version_positive check (wallet_version >= 1),
        constraint wallet_ledger_entries_balanced check (
          (direction = 'CREDIT' and balance_after = balance_before + amount)
          or (direction = 'DEBIT' and balance_after = balance_before - amount)
        )
      );
    `);

    this.addSql(`
      create table inbox_messages (
        consumer_name text        not null,
        message_id    text        not null,
        payload_hash  text        not null,
        received_at   timestamptz not null,
        processed_at  timestamptz,
        primary key (consumer_name, message_id)
      );
    `);

    this.addSql(`
      create table outbox_messages (
        id              uuid        primary key,
        seq             bigint      generated always as identity,
        aggregate_id    uuid        not null,
        event_type      text        not null,
        payload         jsonb       not null,
        occurred_at     timestamptz not null,
        attempts        integer     not null default 0,
        next_attempt_at timestamptz not null,
        published_at    timestamptz,
        last_error      text,
        constraint outbox_messages_attempts_non_negative check (attempts >= 0)
      );
    `);
    // Relay scan: unpublished rows in commit order; published rows drop out of the index.
    this.addSql(`
      create index outbox_messages_pending_idx
        on outbox_messages (next_attempt_at, seq)
        where published_at is null;
    `);
  }

  override down(): void {
    this.addSql('drop table if exists outbox_messages;');
    this.addSql('drop table if exists inbox_messages;');
    this.addSql('drop table if exists wallet_ledger_entries;');
    this.addSql('drop table if exists wager_transactions;');
    this.addSql('drop table if exists wallets;');
  }
}
