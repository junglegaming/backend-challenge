import { waitFor, type TestDatabase, type TestQueues } from './infra';

/** Every queue drained, no reference still pending, every event published. */
export async function waitForQuiescence(db: TestDatabase, queues: TestQueues, timeoutMs = 60_000): Promise<void> {
  await waitFor(
    async () => {
      const depth = await queues.depth('wager');
      if (depth.visible + depth.inFlight > 0) return false;
      const [row] = await db.sql`
        select (select count(*) from wager_transactions where status = 'PENDING_REFERENCE')::int as pending,
               (select count(*) from outbox_messages where published_at is null)::int as unpublished`;
      return row?.pending === 0 && row?.unpublished === 0;
    },
    { timeoutMs, intervalMs: 250, what: 'the system to settle' },
  );
}
