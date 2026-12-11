/**
 * Real-Postgres coverage for a deferred init job nothing can run. The init job
 * has no `execution_jobs` row until an agent reports it, so only the real
 * queue, probe, tracker and precursor watcher show whether the job that waits
 * on it fails and whether the run completes. Gated on
 * `KICI_TEST_ADMIN_DATABASE_URL`.
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import { ExecutionJobStatus, ExecutionRunStatus, InitFailureCategory } from '@kici-dev/engine';
import { createMigrationProvider } from '../db/migration-provider.js';
import type { Database } from '../db/types.js';
import { ExecutionTracker } from '../reporting/execution-tracker.js';
import { JobQueue, type QueuedJobInput } from '../queue/job-queue.js';
import { terminalizeUnroutableJob } from '../queue/terminalize-unroutable.js';
import {
  createUnroutableProbeHandler,
  makeRoutingReasonWriter,
} from '../queue/unroutable-probe.js';
import { PendingInitTracker } from '../cache/pending-inits.js';
import { PendingPrecursorDbWatcher } from '../cache/pending-precursor-db-watcher.js';
import { settlePendingPrecursor } from '../cache/precursor-result.js';
import { describeWithTestDb } from '@kici-dev/test-support/test-db';
import {
  dispatchMatchedWorkflow,
  type WorkflowDispatchContext,
} from './dispatch-matched-workflow.js';
import { makeSingleJobContext } from './dispatch-matched-workflow.test-helpers.js';

const bundle = {
  repoUrlBuilder: { buildCloneUrl: (repo: string) => `https://git.example/${repo}.git` },
} as unknown as WorkflowDispatchContext['bundle'];

describeWithTestDb<Database>(
  'dispatchMatchedWorkflow — a deferred init job nothing can run, against a real database',
  { prefix: 'kici_deferred_init_unroutable', provider: createMigrationProvider() },
  (getDb) => {
    let db: Kysely<Database>;
    beforeAll(() => {
      ({ db } = getDb());
    });

    /**
     * Dispatch the fixture workflow, whose `build` job has a dynamic env and so
     * defers to an init job. The init job is queued with no backend, as a fleet
     * with no init runner for its platform leaves it.
     */
    async function dispatchWithUnroutableInit() {
      const queue = new JobQueue(db, { maxDepth: 1000, defaultTimeoutMs: 600_000 });
      const pendingInits = new PendingInitTracker();
      const completedJobs: Array<{ jobName: string; status: string }> = [];
      const completedRuns: string[] = [];
      const tracker = new ExecutionTracker({
        db,
        onJobComplete: (d) => completedJobs.push({ jobName: d.jobName, status: d.status }),
        onExecutionComplete: (_runId, status) => completedRuns.push(status),
      });
      const hold = vi.spyOn(tracker, 'holdRunForPendingJobs');
      const release = vi.spyOn(tracker, 'releasePendingJobsHold');
      const { ctx } = makeSingleJobContext({
        bundle,
        fullRepo: true,
        withDynamicEnv: true,
        db,
        executionTracker: tracker,
        pendingInits,
      });
      ctx.runId = randomUUID();
      const dispatched: QueuedJobInput[] = [];
      (ctx.deps as unknown as Record<string, unknown>).dispatcher = {
        dispatch: async (input: QueuedJobInput) => {
          dispatched.push(input);
          return { status: 'queued-no-backend' as const, jobId: await queue.enqueue(input) };
        },
      };

      await dispatchMatchedWorkflow(ctx);
      await vi.waitFor(() => expect(pendingInits.size).toBe(1));
      const [initJobId] = pendingInits.trackedJobIds();

      const watcher = new PendingPrecursorDbWatcher({
        db,
        pendingInits,
        executionTracker: tracker,
      });
      return {
        runId: ctx.runId,
        queue,
        pendingInits,
        tracker,
        watcher,
        initJobId: initJobId!,
        dispatched,
        completedJobs,
        completedRuns,
        tasksSettled: () =>
          vi.waitFor(() => {
            expect(hold).toHaveBeenCalled();
            expect(release).toHaveBeenCalledTimes(hold.mock.calls.length);
          }),
      };
    }

    /** The unroutable probe as `orchestrator-core` wires it, with a 1 ms grace. */
    function probe(
      run: Awaited<ReturnType<typeof dispatchWithUnroutableInit>>,
      routable: () => boolean,
    ) {
      return createUnroutableProbeHandler({
        queue: run.queue,
        getGraceMs: async () => 1,
        canRouteLabels: routable,
        setRoutingReason: makeRoutingReasonWriter(db),
        terminalize: async (job) => {
          await terminalizeUnroutableJob(
            { db, executionTracker: run.tracker, canRouteLabels: routable },
            job,
          );
          await run.tracker.completeRunUnlessRegistering(job.runId);
        },
      });
    }

    /**
     * Two probe ticks across the 1 ms grace: the first starts the grace window,
     * the second fails the job or, when `meanwhile` made it routable, clears it.
     */
    async function tickAcrossGrace(tick: () => Promise<void>, meanwhile?: () => void) {
      await tick();
      meanwhile?.();
      await new Promise((r) => setTimeout(r, 5));
      await tick();
    }

    function jobRows(runId: string) {
      return db
        .selectFrom('execution_jobs')
        .select(['job_name', 'status', 'error_message', 'init_failure'])
        .where('run_id', '=', runId)
        .execute();
    }

    function runRow(runId: string) {
      return db
        .selectFrom('execution_runs')
        .select(['status'])
        .where('run_id', '=', runId)
        .executeTakeFirstOrThrow();
    }

    it('fails the waiting job and completes the run once the grace window fails the init job', async () => {
      const run = await dispatchWithUnroutableInit();
      await tickAcrossGrace(probe(run, () => false));

      // While the waiting job is still to register, the init job's terminal row
      // alone must not complete the run.
      // fails-when: the probe completes the run from the rows, ignoring this coordinator's hold
      expect((await runRow(run.runId)).status).not.toBe(ExecutionRunStatus.enum.failed);

      // fails-when: the init job has no row to settle on, so the watcher settles nothing and the
      // run stays open with its `build` check queued
      expect(await run.watcher.tick()).toBe(1);
      await run.tasksSettled();

      const rows = await jobRows(run.runId);
      expect(rows.find((r) => r.job_name === run.dispatched[0]!.jobName)).toMatchObject({
        status: ExecutionJobStatus.enum.unroutable,
        error_message: expect.stringContaining('No connected agent or scaler backend'),
      });
      expect(rows.find((r) => r.job_name === 'build')).toMatchObject({
        status: ExecutionJobStatus.enum.failed,
        error_message: expect.stringContaining('No connected agent or scaler backend'),
        init_failure: {
          scope: 'job',
          category: InitFailureCategory.enum.no_agent,
          jobName: 'build',
          message: expect.stringContaining('runsOn [kici:role:init-runner'),
        },
      });
      expect((await runRow(run.runId)).status).toBe(ExecutionRunStatus.enum.failed);
      // The `build` check run and the run itself reach a terminal status.
      expect(run.completedJobs).toContainEqual({
        jobName: 'build',
        status: ExecutionJobStatus.enum.failed,
      });
      expect(run.completedRuns).toEqual([ExecutionRunStatus.enum.failed]);
      expect(run.pendingInits.size).toBe(0);
    });

    it('writes no row for a job already recorded under another id, or for a run with no row', async () => {
      const run = await dispatchWithUnroutableInit();
      await tickAcrossGrace(probe(run, () => false));
      await run.watcher.tick();
      await run.tasksSettled();
      const before = await jobRows(run.runId);
      expect(before.length).toBeGreaterThan(0);

      const facts = {
        lastProvisioningError: null,
        runsOnLabels: [],
        runsOnPatterns: [],
        excludeLabels: [],
        excludePatterns: [],
      };
      const deps = { db, executionTracker: run.tracker, canRouteLabels: () => false };
      // breaks-if-wrong: `build` already has its terminal row, so a second
      // queue entry under the same name must not add another
      await expect(
        terminalizeUnroutableJob(deps, {
          ...facts,
          id: randomUUID(),
          runId: run.runId,
          jobName: 'build',
        }),
      ).resolves.toBeNull();
      expect(await jobRows(run.runId)).toHaveLength(before.length);

      // A global eval round has no run row.
      const roundRunId = randomUUID();
      await expect(
        terminalizeUnroutableJob(deps, {
          ...facts,
          id: randomUUID(),
          runId: roundRunId,
          jobName: '__globaleval__org/pipelines__abc',
        }),
      ).resolves.toBeNull();
      expect(await jobRows(roundRunId)).toEqual([]);
    });

    it('dispatches the waiting job when the init job gets capacity and succeeds', async () => {
      const run = await dispatchWithUnroutableInit();
      let routable = false;
      // An init runner connects inside the grace window.
      await tickAcrossGrace(
        probe(run, () => routable),
        () => {
          routable = true;
        },
      );

      // breaks-if-wrong: a deferred init job that gets capacity is still claimed, runs, and
      // releases its waiting job
      const [queued] = await db
        .selectFrom('dispatch_queue')
        .select(['status', 'unroutable_since'])
        .where('id', '=', run.initJobId)
        .execute();
      expect(queued).toMatchObject({ status: 'pending', unroutable_since: null });

      const data = { initComplete: true, initResult: { env: { MODE: 'ci' } } };
      settlePendingPrecursor(
        { pendingInits: run.pendingInits },
        { jobId: run.initJobId, state: ExecutionJobStatus.enum.success, data },
      );
      await run.tracker.onJobStatus(
        run.runId,
        run.initJobId,
        ExecutionJobStatus.enum.success,
        Date.now(),
        'agent-1',
        data,
      );
      await run.tasksSettled();

      expect(run.dispatched.map((d) => d.jobName)).toContain('build');
      const rows = await jobRows(run.runId);
      expect(rows.filter((r) => r.status === ExecutionJobStatus.enum.unroutable)).toEqual([]);
      expect(rows.filter((r) => r.status === ExecutionJobStatus.enum.failed)).toEqual([]);
      expect((await runRow(run.runId)).status).not.toBe(ExecutionRunStatus.enum.failed);
    });
  },
);
