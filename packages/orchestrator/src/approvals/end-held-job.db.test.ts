import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import {
  ExecutionJobStatus,
  ExecutionRunStatus,
  HoldScope,
  HoldType,
  RunFailureClass,
} from '@kici-dev/engine';
import { describeWithTestDb } from '@kici-dev/test-support/test-db';
import { createMigrationProvider } from '../db/migration-provider.js';
import { HeldRunStatus } from '../contexts/held-runs.js';
import type { Database, HeldRun } from '../db/types.js';
import {
  consumePendingJobContext,
  dispatchReadyJob,
  storePendingJobContext,
} from '../pipeline/processor.js';
import { DispatchQueueStatus } from '../queue/job-queue.js';
import { ExecutionTracker } from '../reporting/execution-tracker.js';
import {
  StaleRunDetector,
  type StaleRunDetectorDeps,
} from '../stale-detector/stale-run-detector.js';
import { startRun } from '../__test-helpers__/tracker.js';
import { jobHoldRejectedReason } from './apply-decision.js';
import {
  createStrandedHeldJobSweep,
  endHeldJob,
  HeldJobEnding,
  STRANDED_HELD_JOB_GRACE_MS,
} from './end-held-job.js';

const REJECTED = jobHoldRejectedReason('wrong branch');
const EXPIRED = `Approval expired for ${HoldScope.enum.job} hold`;
/** A decision old enough for the retry sweep to act on. */
const STRANDED_AGO_MS = STRANDED_HELD_JOB_GRACE_MS + 60_000;

/**
 * Real-Postgres coverage for ending the job of a rejected or expired job-scoped
 * hold. The run finalization it relies on reads the job rows back, so only a
 * real database shows whether the run finalizes once, under the right status.
 */
describeWithTestDb<Database>(
  'endHeldJob against a real database',
  { prefix: 'kici_end_held_job', provider: createMigrationProvider() },
  (getDb) => {
    let db: Kysely<Database>;
    beforeAll(() => {
      ({ db } = getDb());
    });

    /**
     * A run with a running `build` job and a `deploy` job held on its placeholder,
     * with the pending dispatch context the hold resumes from.
     */
    async function runWithHeldDeploy() {
      const onExecutionComplete = vi.fn();
      const onJobComplete = vi.fn();
      const tracker = new ExecutionTracker({ db, onExecutionComplete, onJobComplete });
      const runId = randomUUID();
      const buildId = randomUUID();
      const deployId = `needs-pending-deploy-${randomUUID()}`;
      await startRun(tracker, {
        runId,
        workflowName: 'ci',
        repoIdentifier: 'acme/app',
        ref: 'main',
        sha: 'headsha',
        deliveryId: null,
        jobs: [
          { jobId: buildId, jobName: 'build' },
          { jobId: deployId, jobName: 'deploy' },
        ],
        routingKey: 'github:1',
      });
      await tracker.onJobStatus(runId, buildId, ExecutionJobStatus.enum.running, Date.now());
      await storePendingJobContext(db, runId, 'deploy', {
        jobInput: { runId, jobName: 'deploy', jobConfig: {} } as never,
        runsOnLabels: ['default'],
      });
      const hold = {
        id: randomUUID(),
        run_id: runId,
        job_id: 'deploy',
        hold_scope: HoldScope.enum.job,
      } as HeldRun;
      return { tracker, onExecutionComplete, onJobComplete, runId, buildId, deployId, hold };
    }

    /** A real `held_runs` row on the run's `deploy` job, decided `decidedAgoMs` ago. */
    async function insertDeployHold(
      runId: string,
      status: HeldRunStatus,
      decidedAgoMs = 0,
    ): Promise<HeldRun> {
      return db
        .insertInto('held_runs')
        .values({
          org_id: 'org-1',
          run_id: runId,
          job_id: 'deploy',
          context_id: null,
          hold_type: HoldType.enum.reviewer,
          reason: null,
          approved_by: null,
          step_index: null,
          hold_scope: HoldScope.enum.job,
          status,
          expires_at: new Date(Date.now() + 3_600_000),
          resolved_at:
            status === HeldRunStatus.Pending ? null : new Date(Date.now() - decidedAgoMs),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }

    /** A wait that returns once `parties` callers have reached it. */
    function barrier(parties: number): () => Promise<void> {
      let arrived = 0;
      let open!: () => void;
      const allArrived = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        arrived += 1;
        if (arrived === parties) open();
        return allArrived;
      };
    }

    /** A claim that waits until `parties` callers reach it, then claims for real. */
    function claimAtBarrier(parties: number): typeof consumePendingJobContext {
      const wait = barrier(parties);
      return async (...args) => {
        await wait();
        return consumePendingJobContext(...args);
      };
    }

    function runRow(runId: string) {
      return db
        .selectFrom('execution_runs')
        .select(['status', 'failure_reason', 'failure_class', 'completed_at', 'duration_ms'])
        .where('run_id', '=', runId)
        .executeTakeFirstOrThrow();
    }

    function jobRow(runId: string, jobId: string) {
      return db
        .selectFrom('execution_jobs')
        .select(['status', 'error_message'])
        .where('run_id', '=', runId)
        .where('job_id', '=', jobId)
        .executeTakeFirstOrThrow();
    }

    it('fails only the held job, and finalizes the run once its running sibling ends', async () => {
      const { tracker, onExecutionComplete, runId, buildId, deployId, hold } =
        await runWithHeldDeploy();

      await endHeldJob({ db, executionTracker: tracker }, hold, REJECTED);

      expect(await jobRow(runId, deployId)).toEqual({
        status: ExecutionJobStatus.enum.failed,
        error_message: REJECTED,
      });
      // fails-when: the reject fails the whole run, which finalizes it while `build` still
      // runs; `build` ending later rebuilds and reopens it and fires the callbacks again.
      expect((await runRow(runId)).status).toBe(ExecutionRunStatus.enum.running);
      expect(onExecutionComplete).not.toHaveBeenCalled();

      await tracker.onJobStatus(runId, buildId, ExecutionJobStatus.enum.success, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
      expect(onExecutionComplete.mock.calls[0][1]).toBe(ExecutionRunStatus.enum.failed);
      // fails-when: the run is stamped `never_started`, which notifications render as a
      // system error, for a job a reviewer turned down.
      expect(await runRow(runId)).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_reason: 'Failed jobs: deploy',
        failure_class: RunFailureClass.enum.step_failure,
      });
      expect((await jobRow(runId, deployId)).error_message).toBe(REJECTED);
    });

    it('ends the held job from a coordinator that does not track the run in memory', async () => {
      const { runId, buildId, deployId, hold } = await runWithHeldDeploy();
      // A decision after a restart: the coordinator that started the run is gone.
      const onExecutionComplete = vi.fn();
      const coordinator = new ExecutionTracker({ db, onExecutionComplete });

      // fails-when: the rehydrated placeholder id reaches the `dispatch_queue.id` lookup,
      // which throws on a non-UUID, so the job never ends and the run waits forever.
      await endHeldJob({ db, executionTracker: coordinator }, hold, REJECTED);

      expect(await jobRow(runId, deployId)).toEqual({
        status: ExecutionJobStatus.enum.failed,
        error_message: REJECTED,
      });
      expect((await runRow(runId)).status).toBe(ExecutionRunStatus.enum.running);

      expect(onExecutionComplete).not.toHaveBeenCalled();

      await coordinator.onJobStatus(runId, buildId, ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
      // fails-when: the rehydrated job keeps its placeholder id as its name, so the failure
      // summary names the placeholder instead of the job.
      expect(await runRow(runId)).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_reason: 'Failed jobs: deploy',
      });
    });

    it('lets the owner finalize the run when a sibling coordinator ended the held job', async () => {
      const { tracker, onExecutionComplete, runId, buildId, hold } = await runWithHeldDeploy();
      // The rejection lands on another peer; the owner keeps `deploy` pending in memory.
      const sibling = new ExecutionTracker({ db, onExecutionComplete: vi.fn() });
      await endHeldJob({ db, executionTracker: sibling }, hold, REJECTED);

      await tracker.onJobStatus(runId, buildId, ExecutionJobStatus.enum.success, Date.now());

      // fails-when: the owner reads only its own map, so the run waits for the stale sweep
      // and ends with a generic reason.
      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
      expect(await runRow(runId)).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_reason: 'Failed jobs: deploy',
        failure_class: RunFailureClass.enum.step_failure,
      });
    });

    it('keeps the run open on the owner while a sibling job still runs', async () => {
      // breaks-if-wrong: a non-terminal row must keep the run open after the fold check.
      const { tracker, onExecutionComplete, runId, deployId } = await runWithHeldDeploy();
      await tracker.onJobStatus(runId, deployId, ExecutionJobStatus.enum.failed, Date.now());

      expect(onExecutionComplete).not.toHaveBeenCalled();
      expect((await runRow(runId)).status).toBe(ExecutionRunStatus.enum.running);
    });

    it('control: failing the whole run finalizes it under the running sibling', async () => {
      // The defect the test above guards against, driven through the run-level path: the
      // run row goes terminal at once, stamped `never_started`, while `build` still runs.
      const { tracker, runId } = await runWithHeldDeploy();
      await tracker.failRun(runId, REJECTED);
      expect(await runRow(runId)).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_class: RunFailureClass.enum.never_started,
      });
    });

    it('completes the run through onExecutionComplete when the stale detector expires the hold', async () => {
      const { tracker, onExecutionComplete, runId, buildId, deployId, hold } =
        await runWithHeldDeploy();
      const overdue = { ...hold, org_id: 'org-1', hold_type: HoldType.enum.reviewer } as HeldRun;
      const failRun = vi.fn().mockResolvedValue(undefined);
      const detector = new StaleRunDetector({
        db,
        executionTracker: tracker,
        dispatcher: {} as StaleRunDetectorDeps['dispatcher'],
        registry: {} as StaleRunDetectorDeps['registry'],
        peerRegistry: {} as StaleRunDetectorDeps['peerRegistry'],
        clusterSettings: {} as StaleRunDetectorDeps['clusterSettings'],
        rerouteFlapGraceFallbackMs: 120_000,
        staleThresholdMs: 120_000,
        scanIntervalMs: 60_000,
        heldRunStore: {
          expireOverdue: vi.fn().mockResolvedValue([overdue]),
        } as unknown as StaleRunDetectorDeps['heldRunStore'],
        failRun,
        endHeldJob: (h, reason) => endHeldJob({ db, executionTracker: tracker }, h, reason),
      });

      await (
        detector as unknown as { expireOverdueHolds: () => Promise<void> }
      ).expireOverdueHolds();
      await tracker.onJobStatus(runId, buildId, ExecutionJobStatus.enum.success, Date.now());

      // fails-when: expiry fails the whole run, which never fires `onExecutionComplete`,
      // the one callback wired to `updateWorkflowStatus`, so the `kici/` checks stay queued.
      expect(failRun).not.toHaveBeenCalled();
      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
      expect(onExecutionComplete.mock.calls[0][1]).toBe(ExecutionRunStatus.enum.failed);
      expect((await jobRow(runId, deployId)).error_message).toBe(EXPIRED);
    });

    it('consumes the pending dispatch context of the held job', async () => {
      const { tracker, runId, hold } = await runWithHeldDeploy();

      await endHeldJob({ db, executionTracker: tracker }, hold, REJECTED);

      // fails-when: the context stays, so a later approval of a second hold on the job, or
      // its upstream completing, dispatches a job the run already recorded as failed.
      const left = await db
        .selectFrom('pending_job_contexts')
        .select('job_name')
        .where('run_id', '=', runId)
        .execute();
      expect(left).toEqual([]);
    });

    it('leaves the job to a release that claimed its pending context first', async () => {
      const { tracker, runId, deployId, hold } = await runWithHeldDeploy();
      // The release of a second hold on the job dispatches it: `dispatchReadyJob` claims.
      expect(await consumePendingJobContext(db, runId, 'deploy')).toBeDefined();
      const onJobStatus = vi.spyOn(tracker, 'onJobStatus');

      await endHeldJob({ db, executionTracker: tracker }, hold, REJECTED);

      // fails-when: the ending ignores the lost claim and fails a job the release dispatched.
      expect(onJobStatus).not.toHaveBeenCalled();
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.pending);
    });

    it('does not trust its in-memory context once another peer claimed the row', async () => {
      const { tracker, runId, deployId, hold } = await runWithHeldDeploy();
      // Another peer claims the row; this peer keeps the context in its startup cache.
      const claimedElsewhere = await db
        .deleteFrom('pending_job_contexts')
        .where('run_id', '=', runId)
        .where('job_name', '=', 'deploy')
        .returning('job_name')
        .execute();
      expect(claimedElsewhere).toHaveLength(1);
      const onJobStatus = vi.spyOn(tracker, 'onJobStatus');

      await endHeldJob({ db, executionTracker: tracker }, hold, REJECTED);

      // fails-when: a cache hit counts as the claim, so the job is both dispatched and failed.
      expect(onJobStatus).not.toHaveBeenCalled();
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.pending);
    });

    it('ends the job once when two callers both pass the reads before either claims', async () => {
      const { tracker, runId, deployId, hold } = await runWithHeldDeploy();
      const peer = new ExecutionTracker({ db });
      const ownerEnding = vi.spyOn(tracker, 'onJobStatus');
      const peerEnding = vi.spyOn(peer, 'onJobStatus');
      // Both callers finish every read before either claims, whatever the timing.
      const claimPendingContext = claimAtBarrier(2);

      await Promise.all([
        endHeldJob({ db, executionTracker: tracker, claimPendingContext }, hold, REJECTED),
        endHeldJob({ db, executionTracker: peer, claimPendingContext }, hold, EXPIRED),
      ]);

      // fails-when: both callers pass the plain reads and both drive the job-status fan-out.
      expect(ownerEnding.mock.calls.length + peerEnding.mock.calls.length).toBe(1);
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.failed);
    });

    it('does nothing for a held job that already ended', async () => {
      const { tracker, runId, deployId, hold } = await runWithHeldDeploy();
      const firstEnding = vi.spyOn(tracker, 'onJobStatus');
      await endHeldJob({ db, executionTracker: tracker }, hold, REJECTED);
      // breaks-if-wrong: a job still gated is ended through the job-status path.
      expect(firstEnding).toHaveBeenCalledTimes(1);

      // A coordinator that does not track the run in memory, as after a restart.
      const coordinator = new ExecutionTracker({ db });
      const onJobStatus = vi.spyOn(coordinator, 'onJobStatus');
      await endHeldJob({ db, executionTracker: coordinator }, hold, EXPIRED);

      // fails-when: the second ending re-drives the job status, forwarding a second
      // terminal frame for one job.
      expect(onJobStatus).not.toHaveBeenCalled();
      expect((await jobRow(runId, deployId)).error_message).toBe(REJECTED);
    });

    it('leaves a run that already finished as it was, even with its held job still pending', async () => {
      const { runId, deployId, hold } = await runWithHeldDeploy();
      // A run-level failure that left the placeholder row pending: the shape the tracker
      // rehydrates as a reopenable failed run.
      await db
        .updateTable('execution_runs')
        .set({
          status: ExecutionRunStatus.enum.failed,
          failure_reason: 'No agents available to dispatch jobs',
          failure_class: RunFailureClass.enum.never_started,
          completed_at: new Date(),
          duration_ms: 5,
        })
        .where('run_id', '=', runId)
        .execute();
      const finished = await runRow(runId);
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.pending);

      const onExecutionComplete = vi.fn();
      const coordinator = new ExecutionTracker({ db, onExecutionComplete });
      const onJobStatus = vi.spyOn(coordinator, 'onJobStatus');
      await endHeldJob({ db, executionTracker: coordinator }, hold, EXPIRED);

      // fails-when: the ending rehydrates the finished run, reopens it and rewrites its
      // status, reason, completion time and failure class.
      expect(await runRow(runId)).toEqual(finished);
      expect(onJobStatus).not.toHaveBeenCalled();
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // Control: the same job status sent straight to the tracker does rewrite the run.
      await coordinator.onJobStatus(runId, deployId, ExecutionJobStatus.enum.failed, Date.now());
      expect(await runRow(runId)).not.toEqual(finished);
    });

    function okDispatcher() {
      return {
        dispatch: vi
          .fn()
          .mockResolvedValue({ status: 'dispatched', agentId: 'a1', jobId: randomUUID() }),
      };
    }

    function pendingContextRows(runId: string) {
      return db
        .selectFrom('pending_job_contexts')
        .select('job_name')
        .where('run_id', '=', runId)
        .execute();
    }

    it('does not dispatch a job whose hold was rejected or expired, and keeps its context', async () => {
      for (const status of [HeldRunStatus.Rejected, HeldRunStatus.Expired]) {
        const { runId } = await runWithHeldDeploy();
        // The decision flipped the row; its ending has not claimed the context yet.
        await insertDeployHold(runId, status);
        const dispatcher = okDispatcher();

        await dispatchReadyJob(runId, 'deploy', dispatcher as never, undefined, undefined, db);

        // fails-when: the gate reads only `pending`, so the dispatch claims the context in the
        // window before the ending does, and a rejected job runs.
        expect(dispatcher.dispatch).not.toHaveBeenCalled();
        expect(await pendingContextRows(runId)).toEqual([{ job_name: 'deploy' }]);
      }
    });

    it('dispatches a job whose hold was approved or released', async () => {
      // breaks-if-wrong: a decided-for hold must still let its job run.
      for (const status of [HeldRunStatus.Approved, HeldRunStatus.Released]) {
        const { runId } = await runWithHeldDeploy();
        await insertDeployHold(runId, status);
        const dispatcher = okDispatcher();

        await dispatchReadyJob(runId, 'deploy', dispatcher as never, undefined, undefined, db);

        expect(dispatcher.dispatch).toHaveBeenCalledTimes(1);
        expect(await pendingContextRows(runId)).toEqual([]);
      }
    });

    it('retries the ending of a job whose placeholder appeared after its hold was rejected', async () => {
      // The rejection found no placeholder and returned; the context is still stored.
      const { tracker, onExecutionComplete, runId, buildId, deployId } = await runWithHeldDeploy();
      await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);

      await createStrandedHeldJobSweep({ db, executionTracker: tracker })();

      // fails-when: nothing retries the ending, so the placeholder stays pending and the run
      // never finishes.
      expect(await jobRow(runId, deployId)).toEqual({
        status: ExecutionJobStatus.enum.failed,
        error_message: jobHoldRejectedReason(),
      });
      expect(await pendingContextRows(runId)).toEqual([]);
      await tracker.onJobStatus(runId, buildId, ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
      expect((await runRow(runId)).failure_reason).toBe('Failed jobs: deploy');
    });

    it('retries the ending of a job whose context an earlier ending already claimed', async () => {
      // The earlier ending claimed the context, then its job-status write threw.
      const { tracker, runId, deployId } = await runWithHeldDeploy();
      expect(await consumePendingJobContext(db, runId, 'deploy')).toBeDefined();
      await insertDeployHold(runId, HeldRunStatus.Expired, STRANDED_AGO_MS);

      await createStrandedHeldJobSweep({ db, executionTracker: tracker })();

      // fails-when: the retry needs the claim, which is gone, so the job is never ended.
      expect(await jobRow(runId, deployId)).toEqual({
        status: ExecutionJobStatus.enum.failed,
        error_message: EXPIRED,
      });
    });

    it('leaves a recently decided hold and a released hold to their own paths', async () => {
      // breaks-if-wrong: the retry must not race a decision still ending its job, and must
      // never touch a job a release is resuming.
      const recent = await runWithHeldDeploy();
      await insertDeployHold(recent.runId, HeldRunStatus.Rejected);
      const released = await runWithHeldDeploy();
      await insertDeployHold(released.runId, HeldRunStatus.Released, STRANDED_AGO_MS);

      await createStrandedHeldJobSweep({ db, executionTracker: recent.tracker })();

      for (const { runId, deployId } of [recent, released]) {
        expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.pending);
        expect(await pendingContextRows(runId)).toEqual([{ job_name: 'deploy' }]);
      }
    });

    it('drives the fan-out once when two peers retry two holds of a job at the same time', async () => {
      // A reviewer row and a security row on one job, both rejected: each peer's sweep
      // can pick a different row of the same job, and the retry needs no claim.
      const { tracker, onJobComplete, runId, deployId } = await runWithHeldDeploy();
      const reviewerHold = await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      const securityHold = await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      const peerJobComplete = vi.fn();
      const peer = new ExecutionTracker({ db, onJobComplete: peerJobComplete });
      // Both peers pass every read before either writes the job status.
      const bothRead = barrier(2);
      const readJobIds: Array<string | undefined> = [];
      function afterBothRead(base: ExecutionTracker) {
        return {
          findSyntheticJobId: async (r: string, j: string) => {
            const jobId = await base.findSyntheticJobId(r, j);
            readJobIds.push(jobId);
            await bothRead();
            return jobId;
          },
          onJobStatus: base.onJobStatus.bind(base),
        };
      }

      await Promise.all([
        endHeldJob(
          { db, executionTracker: afterBothRead(tracker) },
          reviewerHold,
          REJECTED,
          HeldJobEnding.Retry,
        ),
        endHeldJob(
          { db, executionTracker: afterBothRead(peer) },
          securityHold,
          REJECTED,
          HeldJobEnding.Retry,
        ),
      ]);

      // fails-when: the second write finds the row already failed, reads it as a verdict
      // another writer left without a fan-out, and fans the job out again.
      expect(readJobIds).toEqual([deployId, deployId]);
      expect(onJobComplete.mock.calls.length + peerJobComplete.mock.calls.length).toBe(1);
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.failed);
    });

    it('control: a second plain write fans the job out again, an exclusive one does not', async () => {
      // The counter the two tests around it read does see a second fan-out.
      const { tracker, onJobComplete, runId, deployId } = await runWithHeldDeploy();
      const peerJobComplete = vi.fn();
      const peer = new ExecutionTracker({ db, onJobComplete: peerJobComplete });
      const failed = ExecutionJobStatus.enum.failed;

      await tracker.onJobStatus(runId, deployId, failed, Date.now(), undefined, {
        error: REJECTED,
      });
      await peer.onJobStatus(runId, deployId, failed, Date.now(), undefined, { error: REJECTED });

      expect(onJobComplete.mock.calls.length + peerJobComplete.mock.calls.length).toBe(2);

      // An exclusive write of the same status leaves the fan-out to the writer.
      const exclusiveJobComplete = vi.fn();
      const exclusivePeer = new ExecutionTracker({ db, onJobComplete: exclusiveJobComplete });
      await exclusivePeer.onJobStatus(runId, deployId, failed, Date.now(), undefined, undefined, {
        exclusive: true,
      });
      expect(exclusiveJobComplete).not.toHaveBeenCalled();
    });

    it('drives the fan-out once when a decision and a retry end the job at the same time', async () => {
      // The reviewer hold's ending failed earlier; a reviewer now rejects the security hold
      // on another peer while the sweep retries the reviewer hold.
      const { tracker, onJobComplete, runId, deployId } = await runWithHeldDeploy();
      const strandedHold = await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      const decidedHold = await insertDeployHold(runId, HeldRunStatus.Rejected);
      const peerJobComplete = vi.fn();
      const peer = new ExecutionTracker({ db, onJobComplete: peerJobComplete });
      const bothRead = barrier(2);
      const readsFirst = (base: ExecutionTracker) => ({
        findSyntheticJobId: async (r: string, j: string) => {
          const jobId = await base.findSyntheticJobId(r, j);
          await bothRead();
          return jobId;
        },
        onJobStatus: base.onJobStatus.bind(base),
      });
      // The decision claims the context; the retry claims after it, finds the context
      // gone, and goes on to end the job too.
      let decisionClaimed!: () => void;
      const afterDecisionClaim = new Promise<void>((resolve) => {
        decisionClaimed = resolve;
      });
      const decisionClaim: typeof consumePendingJobContext = async (...args) => {
        const claimed = await consumePendingJobContext(...args);
        decisionClaimed();
        return claimed;
      };
      const retryClaim: typeof consumePendingJobContext = async (...args) => {
        await afterDecisionClaim;
        return consumePendingJobContext(...args);
      };

      await Promise.all([
        endHeldJob(
          { db, executionTracker: readsFirst(peer), claimPendingContext: decisionClaim },
          decidedHold,
          REJECTED,
        ),
        endHeldJob(
          { db, executionTracker: readsFirst(tracker), claimPendingContext: retryClaim },
          strandedHold,
          REJECTED,
          HeldJobEnding.Retry,
        ),
      ]);

      // fails-when: the decision and the retry both write the status, and the later one
      // fans the job out a second time.
      expect(onJobComplete.mock.calls.length + peerJobComplete.mock.calls.length).toBe(1);
      expect((await jobRow(runId, deployId)).error_message).toBe(REJECTED);
    });

    it('leaves a stranded job alone once a dispatch of it is on record', async () => {
      // The dispatcher sent the job, then the placeholder swap threw: the placeholder
      // stays, and the dispatch claimed the context.
      const { tracker, runId, deployId } = await runWithHeldDeploy();
      expect(await consumePendingJobContext(db, runId, 'deploy')).toBeDefined();
      await db
        .insertInto('dispatch_queue')
        .values({
          run_id: runId,
          workflow_name: 'ci',
          job_name: 'deploy',
          runs_on_labels: JSON.stringify(['default']),
          job_config: '{}',
          repo_url: 'https://example.com/acme/app.git',
          ref: 'main',
          sha: 'headsha',
          status: DispatchQueueStatus.Dispatched,
          delivery_id: `d-${runId}`,
          routing_key: 'github:1',
        })
        .execute();
      await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      const onJobStatus = vi.spyOn(tracker, 'onJobStatus');

      await createStrandedHeldJobSweep({ db, executionTracker: tracker })();

      // fails-when: the retry reads the missing context as "never dispatched" and fails a
      // job an agent runs.
      expect(onJobStatus).not.toHaveBeenCalled();
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.pending);
    });

    it('retries a stranded hold whatever the age of its decision', async () => {
      // No coordinator ran for days after the decision, as after a long outage.
      const { tracker, runId, deployId } = await runWithHeldDeploy();
      await insertDeployHold(runId, HeldRunStatus.Rejected, 3 * 24 * 60 * 60 * 1000);

      await createStrandedHeldJobSweep({ db, executionTracker: tracker })();

      // fails-when: the sweep bounds the decision age, so the gate refuses the job forever
      // and its run never finishes.
      expect((await jobRow(runId, deployId)).status).toBe(ExecutionJobStatus.enum.failed);
    });

    it('moves past a hold whose ending keeps failing, oldest decision first', async () => {
      const base = new ExecutionTracker({ db });
      await createStrandedHeldJobSweep({ db, executionTracker: base })();
      // Inserted newest first, so a read in insertion order takes them backwards.
      const newest = await runWithHeldDeploy();
      await insertDeployHold(newest.runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      const middle = await runWithHeldDeploy();
      await insertDeployHold(middle.runId, HeldRunStatus.Rejected, STRANDED_AGO_MS + 3_600_000);
      const failing = await runWithHeldDeploy();
      await insertDeployHold(failing.runId, HeldRunStatus.Rejected, STRANDED_AGO_MS + 7_200_000);
      const failingWrites = vi.fn();
      const sweep = createStrandedHeldJobSweep(
        {
          db,
          executionTracker: {
            findSyntheticJobId: base.findSyntheticJobId.bind(base),
            onJobStatus: async (...args: Parameters<ExecutionTracker['onJobStatus']>) => {
              if (args[0] !== failing.runId) return base.onJobStatus(...args);
              failingWrites();
              throw new Error('job-status write failed');
            },
          },
        },
        1,
      );
      const status = async ({ runId, deployId }: { runId: string; deployId: string }) =>
        (await jobRow(runId, deployId)).status;

      await sweep();
      expect(failingWrites).toHaveBeenCalledTimes(1);
      expect(await status(middle)).toBe(ExecutionJobStatus.enum.pending);
      await sweep();
      // fails-when: each sweep starts again from the oldest hold, so the failing ending
      // takes the only place every time and the later jobs are never retried.
      expect(await status(middle)).toBe(ExecutionJobStatus.enum.failed);
      expect(await status(newest)).toBe(ExecutionJobStatus.enum.pending);
      await sweep();
      expect(await status(newest)).toBe(ExecutionJobStatus.enum.failed);
      // breaks-if-wrong: after the last hold, the next sweeps start again from the oldest.
      await sweep();
      await sweep();
      expect(failingWrites).toHaveBeenCalledTimes(2);

      await createStrandedHeldJobSweep({ db, executionTracker: base })();
      expect(await status(failing)).toBe(ExecutionJobStatus.enum.failed);
    });

    it('selects no hold whose job dispatched or whose run is not live', async () => {
      // `endHeldJob` refuses each of these on its own reads. The sweep's filters keep them
      // out of the batch, so they never take the places of jobs it can end.
      const sweeper = new ExecutionTracker({ db });
      await createStrandedHeldJobSweep({ db, executionTracker: sweeper })();

      const tracker = new ExecutionTracker({ db });
      const dispatchedRunId = randomUUID();
      await startRun(tracker, {
        runId: dispatchedRunId,
        workflowName: 'ci',
        repoIdentifier: 'acme/app',
        ref: 'main',
        sha: 'headsha',
        deliveryId: null,
        jobs: [{ jobId: randomUUID(), jobName: 'deploy' }],
        routingKey: 'github:1',
      });
      await insertDeployHold(dispatchedRunId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      for (const status of [ExecutionRunStatus.enum.held, ExecutionRunStatus.enum.failed]) {
        const { runId } = await runWithHeldDeploy();
        await db
          .updateTable('execution_runs')
          .set({ status })
          .where('run_id', '=', runId)
          .execute();
        await insertDeployHold(runId, HeldRunStatus.Rejected, STRANDED_AGO_MS);
      }

      // fails-when: the sweep drops its placeholder filter or its live-run filter, and
      // selects the dispatched job or a held or finished run.
      expect(await createStrandedHeldJobSweep({ db, executionTracker: sweeper })()).toBe(0);
    });
  },
);
