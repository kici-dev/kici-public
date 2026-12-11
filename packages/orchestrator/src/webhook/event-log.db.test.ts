/**
 * Real-Postgres coverage for the `event_log` upsert arms that a mock cannot
 * evaluate: the conflict update reads the existing row's status, and a
 * replay's verdict must replace a shed breadcrumb. Gated on
 * `KICI_TEST_ADMIN_DATABASE_URL`.
 */
import { beforeAll, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { EventLogSource, EventLogStatus } from '@kici-dev/engine';
import { describeWithTestDb } from '@kici-dev/test-support/test-db';
import { createMigrationProvider } from '../db/migration-provider.js';
import type { Database } from '../db/types.js';
import type { LogStorage } from '../reporting/log-storage.js';
import type { WebhookInfo } from './handler.js';
import { EventLogWriter } from './event-log.js';
import { GenericGateVerdict } from './generic-delivery-gate.js';
import { recordShedReplayStopped } from './shed-breadcrumb.js';

const ORG_ID = 'org-event-log-db';
const body = { raw: Buffer.from('{"ref":"refs/heads/main"}') };
const storage = { append: async () => undefined } as unknown as LogStorage;

const info = (deliveryId: string, event: string): WebhookInfo => ({
  routingKey: `generic:${ORG_ID}:src-1`,
  deliveryId,
  event,
  action: null,
  provider: 'generic',
  payload: {},
});

describeWithTestDb<Database>(
  'EventLogWriter upsert (real Postgres)',
  { prefix: 'kici_event_log_upsert', provider: createMigrationProvider() },
  (getDb) => {
    let db: Kysely<Database>;
    let writer: EventLogWriter;

    beforeAll(() => {
      ({ db } = getDb());
      writer = new EventLogWriter(db, storage, { maxPayloadBytes: 1024 * 1024 });
    });

    const row = (deliveryId: string) =>
      db
        .selectFrom('event_log')
        .select(['event', 'status'])
        .where('org_id', '=', ORG_ID)
        .where('delivery_id', '=', deliveryId)
        .executeTakeFirstOrThrow();

    const shed = (deliveryId: string, event: string) =>
      writer.record(
        info(deliveryId, event),
        body,
        {
          orgId: ORG_ID,
          source: EventLogSource.enum.relay,
          status: EventLogStatus.enum.shed,
          errorMessage: 'ingest admission shed: test',
        },
        { onlyIfAbsent: true },
      );

    const processed = (deliveryId: string, event: string) =>
      writer.record(info(deliveryId, event), body, {
        orgId: ORG_ID,
        source: EventLogSource.enum.relay,
        status: EventLogStatus.enum.processed,
      });

    // fails-when: the conflict update leaves `event` alone — the processed row
    // then keeps the Platform's pre-verify event `Push Hook`.
    it("replaces a shed breadcrumb's event with the replay's resolved event", async () => {
      await shed('d-shed', 'Push Hook');
      await processed('d-shed', 'push');
      expect(await row('d-shed')).toEqual({ event: 'push', status: EventLogStatus.enum.processed });
    });

    // breaks-if-wrong: an outcome row that is not a breadcrumb keeps the event
    // of the first delivery.
    it('keeps the first event of a row that is not a shed breadcrumb', async () => {
      await writer.record(info('d-recv', 'push'), body, {
        orgId: ORG_ID,
        source: EventLogSource.enum.relay,
        status: EventLogStatus.enum.received,
      });
      await processed('d-recv', 'other');
      expect(await row('d-recv')).toEqual({ event: 'push', status: EventLogStatus.enum.processed });
    });

    const stopped = (deliveryId: string, verdict: GenericGateVerdict, reason: string | null) =>
      recordShedReplayStopped(
        { eventLog: writer, resolveOrgId: async () => ORG_ID },
        info(deliveryId, 'push'),
        verdict,
        reason,
      );

    const outcomeRow = (deliveryId: string) =>
      db
        .selectFrom('event_log')
        .select(['event', 'status', 'error_message'])
        .where('org_id', '=', ORG_ID)
        .where('delivery_id', '=', deliveryId)
        .executeTakeFirstOrThrow();

    // fails-when: a replay that the source's filter stops writes no row — the
    // breadcrumb then stays `shed` with the Platform's event.
    it('replaces a shed breadcrumb with the verdict of a filtered replay', async () => {
      await shed('d-filtered', 'Push Hook');
      await stopped('d-filtered', GenericGateVerdict.enum.filtered, "Event 'push' not in list");
      expect(await outcomeRow('d-filtered')).toEqual({
        event: 'push',
        status: EventLogStatus.enum.received,
        error_message: "Event 'push' not in list",
      });
    });

    it('replaces a shed breadcrumb with duplicate for a replay inside the dedup window', async () => {
      await shed('d-duplicate', 'Push Hook');
      await stopped('d-duplicate', GenericGateVerdict.enum.duplicate, null);
      expect(await outcomeRow('d-duplicate')).toEqual({
        event: 'push',
        status: EventLogStatus.enum.duplicate,
        error_message: null,
      });
    });

    it('leaves a processed row alone when a re-shed breadcrumb arrives', async () => {
      await processed('d-reshed', 'push');
      await shed('d-reshed', 'Push Hook');
      expect(await row('d-reshed')).toEqual({
        event: 'push',
        status: EventLogStatus.enum.processed,
      });
    });
  },
);
