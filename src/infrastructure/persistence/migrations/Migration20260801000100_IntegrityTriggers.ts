import { Migration } from '@mikro-orm/migrations';

/**
 * Invariants that span rows or tables, enforced by PostgreSQL itself:
 *
 *  - append-only ledger; wallets and transactions are never deleted;
 *  - ledger chain: each entry starts where the previous one ended, versions
 *    are contiguous;
 *  - wallet version moves by exactly one per balance change, and never alone;
 *  - at COMMIT (deferred constraint triggers): the wallet's balance/version
 *    equal its latest ledger entry, every entry belongs to a PROCESSED,
 *    balance-moving transaction with the same amount and a coherent
 *    direction, and every such transaction has its entry;
 *  - transactions in a terminal status never change; identity fields never
 *    change.
 *
 * Violations raise SQLSTATE 23514/23001 with a named constraint, which the
 * application classifies as a permanent failure. Messages carry ids, never
 * amounts.
 */
export class Migration20260801000100_IntegrityTriggers extends Migration {
  override up(): void {
    this.addSql(`
      create function forbid_operation() returns trigger language plpgsql as $$
      begin
        raise exception '% on % is not allowed', tg_op, tg_table_name
          using errcode = 'restrict_violation', constraint = tg_argv[0];
      end;
      $$;
    `);

    // --- ledger: append-only + chained -------------------------------------------
    this.addSql(`
      create trigger wallet_ledger_entries_append_only
        before update or delete on wallet_ledger_entries
        for each row execute function forbid_operation('wallet_ledger_entries_append_only');
    `);
    this.addSql(`
      create trigger wallet_ledger_entries_no_truncate
        before truncate on wallet_ledger_entries
        for each statement execute function forbid_operation('wallet_ledger_entries_append_only');
    `);
    this.addSql(`
      create function wallet_ledger_entries_enforce_chain() returns trigger language plpgsql as $$
      declare
        previous record;
      begin
        select wallet_version, balance_after into previous
          from wallet_ledger_entries
         where wallet_id = new.wallet_id
         order by wallet_version desc
         limit 1;
        if found then
          if new.wallet_version <> previous.wallet_version + 1 then
            raise exception 'ledger entry for wallet % must have version %, got %',
              new.wallet_id, previous.wallet_version + 1, new.wallet_version
              using errcode = 'check_violation', constraint = 'wallet_ledger_entries_chain';
          end if;
          if new.balance_before <> previous.balance_after then
            raise exception 'ledger chain broken for wallet % at version %', new.wallet_id, new.wallet_version
              using errcode = 'check_violation', constraint = 'wallet_ledger_entries_chain';
          end if;
        elsif new.balance_before <> 0 or new.wallet_version not in (1, 2) then
          raise exception 'first ledger entry of wallet % must start from zero at version 1 or 2', new.wallet_id
            using errcode = 'check_violation', constraint = 'wallet_ledger_entries_chain';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallet_ledger_entries_enforce_chain
        before insert on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_enforce_chain();
    `);

    // --- wallets: identity immutable, version semantics, never deleted ----------
    this.addSql(`
      create function wallets_guard() returns trigger language plpgsql as $$
      begin
        if tg_op = 'INSERT' then
          if new.version <> 1 then
            raise exception 'wallet % must be created at version 1', new.id
              using errcode = 'check_violation', constraint = 'wallets_version_semantics';
          end if;
          return new;
        end if;
        if (new.id, new.player_id, new.currency, new.created_at)
           is distinct from (old.id, old.player_id, old.currency, old.created_at) then
          raise exception 'wallet % identity is immutable', old.id
            using errcode = 'check_violation', constraint = 'wallets_identity_immutable';
        end if;
        if new.balance <> old.balance then
          if new.version <> old.version + 1 then
            raise exception 'wallet % version must increase by exactly one per balance change', old.id
              using errcode = 'check_violation', constraint = 'wallets_version_semantics';
          end if;
        elsif new.version <> old.version then
          raise exception 'wallet % version can only change together with its balance', old.id
            using errcode = 'check_violation', constraint = 'wallets_version_semantics';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallets_guard
        before insert or update on wallets
        for each row execute function wallets_guard();
    `);
    this.addSql(`
      create trigger wallets_no_delete
        before delete on wallets
        for each row execute function forbid_operation('wallets_no_delete');
    `);
    this.addSql(`
      create trigger wallets_no_truncate
        before truncate on wallets
        for each statement execute function forbid_operation('wallets_no_delete');
    `);

    // --- wallet <-> ledger, checked at commit -----------------------------------
    this.addSql(`
      create function assert_wallet_ledger_consistency(target uuid) returns void language plpgsql as $$
      declare
        wallet record;
        latest record;
      begin
        select balance, version into wallet from wallets where id = target;
        if not found then
          return;
        end if;
        select wallet_version, balance_after into latest
          from wallet_ledger_entries
         where wallet_id = target
         order by wallet_version desc
         limit 1;
        if not found then
          if wallet.balance <> 0 or wallet.version <> 1 then
            raise exception 'wallet % has a balance that no ledger entry backs', target
              using errcode = 'check_violation', constraint = 'wallet_ledger_consistency';
          end if;
        elsif latest.wallet_version <> wallet.version or latest.balance_after <> wallet.balance then
          raise exception 'wallet % at version % does not match its latest ledger entry (version %)',
            target, wallet.version, latest.wallet_version
            using errcode = 'check_violation', constraint = 'wallet_ledger_consistency';
        end if;
      end;
      $$;
    `);
    this.addSql(`
      create function wallets_check_ledger_consistency() returns trigger language plpgsql as $$
      begin
        perform assert_wallet_ledger_consistency(new.id);
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger wallets_ledger_consistency
        after insert or update on wallets
        deferrable initially deferred
        for each row execute function wallets_check_ledger_consistency();
    `);

    // --- ledger entry <-> transaction, checked at commit ------------------------
    this.addSql(`
      create function wallet_ledger_entries_check_consistency() returns trigger language plpgsql as $$
      declare
        tx record;
        reference_kind text;
        expected_direction text;
      begin
        perform assert_wallet_ledger_consistency(new.wallet_id);

        select status, kind, wallet_id, amount, currency, reference_transaction_id into tx
          from wager_transactions where id = new.transaction_id;
        if not found then
          return null; -- the deferred foreign key reports the orphan
        end if;
        if tx.status <> 'PROCESSED' then
          raise exception 'ledger entry % belongs to transaction % in status %', new.id, new.transaction_id, tx.status
            using errcode = 'check_violation', constraint = 'wallet_ledger_entries_transaction_processed';
        end if;
        if tx.wallet_id <> new.wallet_id or tx.amount <> new.amount or tx.currency <> new.currency then
          raise exception 'ledger entry % does not match transaction %', new.id, new.transaction_id
            using errcode = 'check_violation', constraint = 'wallet_ledger_entries_transaction_match';
        end if;

        if tx.kind = 'BET' then
          expected_direction := 'DEBIT';
        elsif tx.kind in ('OPENING', 'WIN', 'REFUND') then
          expected_direction := 'CREDIT';
        elsif tx.kind = 'ROLLBACK' then
          select kind into reference_kind from wager_transactions where id = tx.reference_transaction_id;
          expected_direction := case when reference_kind = 'BET' then 'CREDIT' else 'DEBIT' end;
        else
          expected_direction := null; -- LOSS never moves money
        end if;
        if expected_direction is distinct from new.direction then
          raise exception 'ledger direction % is not valid for % transaction %', new.direction, tx.kind, new.transaction_id
            using errcode = 'check_violation', constraint = 'wallet_ledger_entries_transaction_match';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger wallet_ledger_entries_consistency
        after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function wallet_ledger_entries_check_consistency();
    `);

    this.addSql(`
      create function wager_transactions_check_ledger() returns trigger language plpgsql as $$
      declare
        current record;
      begin
        select status, kind into current from wager_transactions where id = new.id;
        if current.status = 'PROCESSED' and current.kind <> 'LOSS'
           and not exists (select 1 from wallet_ledger_entries where transaction_id = new.id) then
          raise exception 'processed transaction % has no ledger entry', new.id
            using errcode = 'check_violation', constraint = 'wager_transactions_ledger_backed';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger wager_transactions_ledger_backed
        after insert or update on wager_transactions
        deferrable initially deferred
        for each row execute function wager_transactions_check_ledger();
    `);

    // --- transactions: terminal states and identity are immutable ---------------
    this.addSql(`
      create function wager_transactions_guard_update() returns trigger language plpgsql as $$
      begin
        if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
          raise exception 'transaction % is % and can no longer change', old.id, old.status
            using errcode = 'check_violation', constraint = 'wager_transactions_terminal_immutable';
        end if;
        if new.status = 'PENDING' and old.status <> 'PENDING' then
          raise exception 'transaction % cannot go back to PENDING', old.id
            using errcode = 'check_violation', constraint = 'wager_transactions_terminal_immutable';
        end if;
        if (new.id, new.provider_id, new.external_transaction_id, new.idempotency_key, new.payload_hash,
            new.wallet_id, new.player_id, new.round_id, new.game_id, new.kind, new.amount, new.currency,
            new.reference_external_transaction_id, new.correlation_id, new.source, new.created_at)
           is distinct from
           (old.id, old.provider_id, old.external_transaction_id, old.idempotency_key, old.payload_hash,
            old.wallet_id, old.player_id, old.round_id, old.game_id, old.kind, old.amount, old.currency,
            old.reference_external_transaction_id, old.correlation_id, old.source, old.created_at) then
          raise exception 'transaction % identity is immutable', old.id
            using errcode = 'check_violation', constraint = 'wager_transactions_identity_immutable';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wager_transactions_guard_update
        before update on wager_transactions
        for each row execute function wager_transactions_guard_update();
    `);
    this.addSql(`
      create trigger wager_transactions_no_delete
        before delete on wager_transactions
        for each row execute function forbid_operation('wager_transactions_no_delete');
    `);
    this.addSql(`
      create trigger wager_transactions_no_truncate
        before truncate on wager_transactions
        for each statement execute function forbid_operation('wager_transactions_no_delete');
    `);
  }

  override down(): void {
    this.addSql('drop trigger if exists wager_transactions_no_truncate on wager_transactions;');
    this.addSql('drop trigger if exists wager_transactions_no_delete on wager_transactions;');
    this.addSql('drop trigger if exists wager_transactions_guard_update on wager_transactions;');
    this.addSql('drop function if exists wager_transactions_guard_update();');
    this.addSql('drop trigger if exists wager_transactions_ledger_backed on wager_transactions;');
    this.addSql('drop function if exists wager_transactions_check_ledger();');
    this.addSql('drop trigger if exists wallet_ledger_entries_consistency on wallet_ledger_entries;');
    this.addSql('drop function if exists wallet_ledger_entries_check_consistency();');
    this.addSql('drop trigger if exists wallets_ledger_consistency on wallets;');
    this.addSql('drop function if exists wallets_check_ledger_consistency();');
    this.addSql('drop function if exists assert_wallet_ledger_consistency(uuid);');
    this.addSql('drop trigger if exists wallets_no_truncate on wallets;');
    this.addSql('drop trigger if exists wallets_no_delete on wallets;');
    this.addSql('drop trigger if exists wallets_guard on wallets;');
    this.addSql('drop function if exists wallets_guard();');
    this.addSql('drop trigger if exists wallet_ledger_entries_enforce_chain on wallet_ledger_entries;');
    this.addSql('drop function if exists wallet_ledger_entries_enforce_chain();');
    this.addSql('drop trigger if exists wallet_ledger_entries_no_truncate on wallet_ledger_entries;');
    this.addSql('drop trigger if exists wallet_ledger_entries_append_only on wallet_ledger_entries;');
    this.addSql('drop function if exists forbid_operation();');
  }
}
