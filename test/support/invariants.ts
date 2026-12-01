import { expect } from 'bun:test';
import type { SQL } from 'bun';

/**
 * The final invariant of every test, checked with plain SQL (independent of
 * the application code under test):
 *
 *   wallet.balance == balance rebuilt from the ledger
 *
 * plus the properties that make that equality meaningful: no negative
 * balances, one ledger entry per balance-moving PROCESSED transaction and none
 * for anything else, unbroken chains, and no transaction reversed twice.
 */
export async function assertLedgerInvariants(sql: SQL): Promise<void> {
  const balanceMismatches = await sql`
    select w.id, w.balance::text as stored,
           coalesce(sum(case e.direction when 'CREDIT' then e.amount else -e.amount end), 0)::numeric(20, 2)::text as rebuilt
      from wallets w
      left join wallet_ledger_entries e on e.wallet_id = w.id
     group by w.id, w.balance
    having w.balance <> coalesce(sum(case e.direction when 'CREDIT' then e.amount else -e.amount end), 0)`;
  expect(balanceMismatches).toEqual([]);

  const [negative] = await sql`
    select (select count(*) from wallets where balance < 0)::int
         + (select count(*) from wallet_ledger_entries where balance_after < 0)::int as count`;
  expect(negative?.count).toBe(0);

  const versionMismatches = await sql`
    select w.id from wallets w
     where w.version <> coalesce((select max(wallet_version) from wallet_ledger_entries e where e.wallet_id = w.id), 1)`;
  expect(versionMismatches).toEqual([]);

  const brokenChains = await sql`
    select wallet_id, wallet_version from (
      select wallet_id, wallet_version, balance_before,
             lag(balance_after) over (partition by wallet_id order by wallet_version) as previous_after
        from wallet_ledger_entries) chained
     where balance_before <> coalesce(previous_after, 0)`;
  expect(brokenChains).toEqual([]);

  const wrongEntryCounts = await sql`
    select t.id, t.kind, t.status, count(e.id)::int as entries
      from wager_transactions t
      left join wallet_ledger_entries e on e.transaction_id = t.id
     group by t.id, t.kind, t.status
    having count(e.id) <> case when t.status = 'PROCESSED' and t.kind <> 'LOSS' then 1 else 0 end`;
  expect(wrongEntryCounts).toEqual([]);

  const doubleReversals = await sql`
    select reference_transaction_id from wager_transactions
     where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK')
     group by reference_transaction_id having count(*) > 1`;
  expect(doubleReversals).toEqual([]);
}

export async function walletBalance(sql: SQL, walletId: string): Promise<string> {
  const [row] = await sql`select balance::text as balance from wallets where id = ${walletId}`;
  return row?.balance as string;
}

export async function countRows(sql: SQL, table: string, where = 'true'): Promise<number> {
  const [row] = await sql.unsafe(`select count(*)::int as count from ${table} where ${where}`);
  return row?.count as number;
}
