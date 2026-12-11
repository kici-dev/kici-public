import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import { HoldScope, HoldType } from '@kici-dev/engine';
import { describeWithTestDb } from '@kici-dev/test-support/test-db';
import { createMigrationProvider } from '../db/migration-provider.js';
import type { Database } from '../db/types.js';
import {
  StaleRunDetector,
  type StaleRunDetectorDeps,
} from '../stale-detector/stale-run-detector.js';
import { HeldRunStatus, HeldRunStore } from './held-runs.js';

const ORG = 'org-expiry';
const PAST = new Date(Date.now() - 60_000);
const FUTURE = new Date(Date.now() + 3_600_000);

/**
 * Real-Postgres coverage for the expiry claim: the flip from `pending` to
 * `expired` is what lets the stale detector act on a hold, so a hold a reviewer
 * decides is never also expired.
 */
describeWithTestDb<Database>(
  'held-run expiry against a real database',
  { prefix: 'kici_held_run_expiry', provider: createMigrationProvider() },
  (getDb) => {
    let db: Kysely<Database>;
    let store: HeldRunStore;
    beforeAll(() => {
      ({ db } = getDb());
      store = new HeldRunStore(db);
    });

    async function insertHold(fields: { scope: string; status?: string; expiresAt?: Date }) {
      return db
        .insertInto('held_runs')
        .values({
          org_id: ORG,
          run_id: randomUUID(),
          job_id: fields.scope === HoldScope.enum.workflow ? 'workflow' : 'deploy',
          context_id: null,
          hold_type: HoldType.enum.reviewer,
          reason: null,
          approved_by: null,
          resolved_at: null,
          step_index: null,
          hold_scope: fields.scope,
          status: fields.status ?? HeldRunStatus.Pending,
          expires_at: fields.expiresAt ?? PAST,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }

    function statusOf(id: string) {
      return db
        .selectFrom('held_runs')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
        .then((row) => row.status);
    }

    it('expires only the pending overdue holds, and returns exactly those', async () => {
      const job = await insertHold({ scope: HoldScope.enum.job });
      const workflow = await insertHold({ scope: HoldScope.enum.workflow });
      const decided = await insertHold({
        scope: HoldScope.enum.job,
        status: HeldRunStatus.Approved,
      });
      const notDue = await insertHold({ scope: HoldScope.enum.job, expiresAt: FUTURE });

      const expired = await store.expireOverdue();

      expect(expired.map((h) => h.id).sort()).toEqual([job.id, workflow.id].sort());
      expect(await statusOf(decided.id)).toBe(HeldRunStatus.Approved);
      expect(await statusOf(notDue.id)).toBe(HeldRunStatus.Pending);
      // The flip is the claim: a second sweep finds nothing left to act on.
      expect(await store.expireOverdue()).toEqual([]);
    });

    it('refuses a decision that races the sweep, so no hold is both approved and expired', async () => {
      const job = await insertHold({ scope: HoldScope.enum.job });
      const workflow = await insertHold({ scope: HoldScope.enum.workflow });
      const holdByRun = new Map([
        [job.run_id, job],
        [workflow.run_id, workflow],
      ]);
      // A reviewer approves the other hold while the sweep routes the first one.
      let raced: Promise<unknown> | undefined;
      const raceDecision = (routedRunId: string) => {
        if (raced) return;
        const other = routedRunId === job.run_id ? workflow : job;
        raced = store.release(ORG, other.id).then(
          () => 'approved',
          (err: Error) => err.message,
        );
        return raced;
      };
      const endHeldJob = vi.fn(async (hold: { run_id: string }) => {
        await raceDecision(hold.run_id);
      });
      const failRun = vi.fn(async (runId: string) => {
        await raceDecision(runId);
      });

      const detector = new StaleRunDetector({
        db,
        executionTracker: {} as StaleRunDetectorDeps['executionTracker'],
        dispatcher: {} as StaleRunDetectorDeps['dispatcher'],
        registry: {} as StaleRunDetectorDeps['registry'],
        peerRegistry: {} as StaleRunDetectorDeps['peerRegistry'],
        clusterSettings: {} as StaleRunDetectorDeps['clusterSettings'],
        rerouteFlapGraceFallbackMs: 120_000,
        staleThresholdMs: 120_000,
        scanIntervalMs: 60_000,
        heldRunStore: store,
        failRun,
        endHeldJob,
      });
      await (
        detector as unknown as { expireOverdueHolds: () => Promise<void> }
      ).expireOverdueHolds();

      // fails-when: the sweep lists the holds, routes them, and only then flips them, so the
      // approval lands and the sweep still fails the job or run it approved.
      expect(await raced).toMatch(/not found or not pending/);
      expect(endHeldJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: job.id }),
        'Approval expired for job hold',
      );
      expect(failRun).toHaveBeenCalledWith(workflow.run_id, 'Approval expired for workflow hold');
      for (const hold of holdByRun.values()) {
        expect(await statusOf(hold.id)).toBe(HeldRunStatus.Expired);
      }
    });
  },
);
